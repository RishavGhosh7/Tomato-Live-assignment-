const crypto = require('crypto');
const { pool, withTransaction } = require('../../db/pool');
const { redis, REDIS_KEYS } = require('../../redis/client');
const { AppError } = require('../../utils/errors');
const { haversineKm, estimateEtaSeconds } = require('../../utils/geo');
const { enqueueDispatchOrder } = require('../dispatch/dispatch.queue');

const LEGAL_TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

function serializeOrder(row) {
  return {
    id: String(row.id),
    customer_id: String(row.customer_id),
    restaurant_id: String(row.restaurant_id),
    rider_id: row.rider_id ? String(row.rider_id) : null,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    items: row.items,
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    dropoff_lat: Number(row.dropoff_lat),
    dropoff_lng: Number(row.dropoff_lng),
    delay_reason: row.delay_reason ? String(row.delay_reason) : null,
    placed_at: new Date(row.placed_at).toISOString(),
    accepted_at: row.accepted_at ? new Date(row.accepted_at).toISOString() : null,
    ready_at: row.ready_at ? new Date(row.ready_at).toISOString() : null,
    assigned_at: row.assigned_at ? new Date(row.assigned_at).toISOString() : null,
    picked_up_at: row.picked_up_at ? new Date(row.picked_up_at).toISOString() : null,
    delivered_at: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    cancelled_at: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
  };
}

async function createOrder(input) {
  const computedTotal =
    input.total !== undefined
      ? input.total
      : input.items.reduce((sum, item) => sum + item.price * item.quantity, 0);

  const requestHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        restaurantId: input.restaurantId,
        items: input.items,
        total: computedTotal,
        dropoff: input.dropoff,
      })
    )
    .digest('hex');

  const result = await withTransaction(async (client) => {
    const existing = await client.query(
      `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2 FOR UPDATE`,
      [input.customerId, input.idempotencyKey]
    );

    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      if (row.request_hash !== requestHash) {
        throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key reused with different request payload');
      }
      return { order: serializeOrder(row), created: false };
    }

    const restRes = await client.query(
      `SELECT id, role, lat, lng FROM actors WHERE id = $1 AND role = 'restaurant'`,
      [input.restaurantId]
    );
    if (restRes.rows.length === 0) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }

    const rest = restRes.rows[0];
    const pickupLat = input.pickup?.lat ?? rest.lat;
    const pickupLng = input.pickup?.lng ?? rest.lng;
    if (pickupLat == null || pickupLng == null) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Pickup coordinates are required when restaurant has no location');
    }

    const insertRes = await client.query(
      `INSERT INTO orders (
        customer_id, restaurant_id, status, payment_status, total, items,
        pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, idempotency_key, request_hash
      ) VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4::jsonb, $5, $6, $7, $8, $9, $10)
      RETURNING *`,
      [
        input.customerId,
        input.restaurantId,
        computedTotal,
        JSON.stringify(input.items),
        pickupLat,
        pickupLng,
        input.dropoff.lat,
        input.dropoff.lng,
        input.idempotencyKey,
        requestHash,
      ]
    );

    const order = serializeOrder(insertRes.rows[0]);
    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role)
       VALUES ($1, NULL, 'PLACED', $2, 'customer')`,
      [order.id, input.customerId]
    );

    return { order, created: true };
  });

  if (result.created) {
    await redis.publish(
      REDIS_KEYS.orderTrackChannel(result.order.id),
      JSON.stringify({
        type: 'order_status',
        order_id: result.order.id,
        status: result.order.status,
        timestamp: new Date().toISOString(),
      })
    );
  }

  return result;
}

async function transitionOrderStatus(orderId, targetStatus, actorId, actorRole) {
  const { order, shouldEnqueueDispatch, freedRiderId } = await withTransaction(async (client) => {
    const res = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    if (res.rows.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    const current = res.rows[0];
    const currentStatus = current.status;

    if (!LEGAL_TRANSITIONS[currentStatus].includes(targetStatus)) {
      throw new AppError(
        409,
        'INVALID_TRANSITION',
        `Cannot transition order from ${currentStatus} to ${targetStatus}`
      );
    }

    if (targetStatus === 'ACCEPTED' || targetStatus === 'READY') {
      if (actorRole !== 'admin' && (actorRole !== 'restaurant' || current.restaurant_id !== actorId)) {
        throw new AppError(403, 'FORBIDDEN', 'Only the restaurant or admin can accept or mark order ready');
      }
    } else if (targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED') {
      if (actorRole !== 'admin' && (actorRole !== 'rider' || current.rider_id !== actorId)) {
        throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or admin can mark picked up or delivered');
      }
    } else if (targetStatus === 'CANCELLED') {
      const isOwner =
        actorRole === 'admin' ||
        (actorRole === 'customer' && current.customer_id === actorId) ||
        (actorRole === 'restaurant' && current.restaurant_id === actorId);
      if (!isOwner) {
        throw new AppError(403, 'FORBIDDEN', 'Not authorized to cancel this order');
      }
    }

    if (targetStatus === 'ACCEPTED' && current.payment_status !== 'SUCCEEDED') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'Order cannot be accepted before payment succeeds');
    }

    const timestampColumnMap = {
      ACCEPTED: 'accepted_at',
      READY: 'ready_at',
      PICKED_UP: 'picked_up_at',
      DELIVERED: 'delivered_at',
      CANCELLED: 'cancelled_at',
    };
    const tsCol = timestampColumnMap[targetStatus];
    const updateSql = tsCol
      ? `UPDATE orders SET status = $1, ${tsCol} = NOW() WHERE id = $2 RETURNING *`
      : `UPDATE orders SET status = $1 WHERE id = $2 RETURNING *`;

    const updatedRes = await client.query(updateSql, [targetStatus, orderId]);

    if (targetStatus === 'CANCELLED') {
      await client.query(
        `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId]
      );
    }

    let freedRider = null;
    if (targetStatus === 'DELIVERED' && current.rider_id) {
      freedRider = String(current.rider_id);
      await client.query(
        `UPDATE riders SET active_orders_count = GREATEST(active_orders_count - 1, 0), updated_at = NOW()
         WHERE actor_id = $1`,
        [freedRider]
      );
    }

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role)
       VALUES ($1, $2, $3, $4, $5)`,
      [orderId, currentStatus, targetStatus, actorId, actorRole]
    );

    return {
      order: serializeOrder(updatedRes.rows[0]),
      shouldEnqueueDispatch: targetStatus === 'READY',
      freedRiderId: freedRider,
    };
  });

  if (freedRiderId) {
    await redis.srem(REDIS_KEYS.riderActiveOrders(freedRiderId), order.id);
  }

  if (shouldEnqueueDispatch) {
    await enqueueDispatchOrder(order.id);
  }

  await redis.publish(
    REDIS_KEYS.orderTrackChannel(order.id),
    JSON.stringify({
      type: 'order_status',
      order_id: order.id,
      status: order.status,
      timestamp: new Date().toISOString(),
    })
  );

  return order;
}

async function getOrderById(orderId, actorId, actorRole) {
  const res = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  if (res.rows.length === 0) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  const order = serializeOrder(res.rows[0]);

  const authorized =
    actorRole === 'admin' ||
    (actorRole === 'customer' && order.customer_id === actorId) ||
    (actorRole === 'restaurant' && order.restaurant_id === actorId) ||
    (actorRole === 'rider' && order.rider_id === actorId);

  if (!authorized) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  if (order.rider_id) {
    const meta = await redis.hgetall(REDIS_KEYS.riderMeta(order.rider_id));
    if (meta && meta.lat && meta.lng) {
      const lat = parseFloat(meta.lat);
      const lng = parseFloat(meta.lng);
      const speed = meta.speed ? parseFloat(meta.speed) : 25;
      order.rider_location = {
        lat,
        lng,
        updated_at: meta.updated_at ? parseInt(meta.updated_at, 10) : Date.now(),
      };
      if (order.status === 'READY' || order.status === 'PICKED_UP') {
        const destLat = order.status === 'READY' ? order.pickup_lat : order.dropoff_lat;
        const destLng = order.status === 'READY' ? order.pickup_lng : order.dropoff_lng;
        order.eta_seconds = estimateEtaSeconds(haversineKm(lat, lng, destLat, destLng), speed);
      }
    }
  }

  return order;
}

module.exports = { createOrder, transitionOrderStatus, getOrderById };
