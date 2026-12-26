const { pool, withTransaction } = require('../../db/pool');
const { redis, REDIS_KEYS } = require('../../redis/client');
const { AppError } = require('../../utils/errors');
const { estimateEtaSeconds, haversineKm } = require('../../utils/geo');
const { config } = require('../../config');

async function updateRiderLocation(riderId, input) {
  const nowMs = Date.now();
  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_KEYS.ridersGeo, input.lng, input.lat, riderId);
  pipeline.hset(REDIS_KEYS.riderMeta(riderId), {
    lat: String(input.lat),
    lng: String(input.lng),
    speed: String(input.speed ?? 25),
    heading: String(input.heading ?? 0),
    updated_at: String(nowMs),
  });
  pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, riderId);
  pipeline.smembers(REDIS_KEYS.riderActiveOrders(riderId));

  const results = await pipeline.exec();
  const activeOrderIds = results?.[3]?.[1] ?? [];

  if (activeOrderIds.length > 0) {
    const ordersRes = await pool.query(
      `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
       FROM orders WHERE id = ANY($1::uuid[]) AND status IN ('READY', 'PICKED_UP')`,
      [activeOrderIds]
    );

    const pubPipeline = redis.pipeline();
    for (const row of ordersRes.rows) {
      const destLat = row.status === 'READY' ? Number(row.pickup_lat) : Number(row.dropoff_lat);
      const destLng = row.status === 'READY' ? Number(row.pickup_lng) : Number(row.dropoff_lng);
      const distKm = haversineKm(input.lat, input.lng, destLat, destLng);
      const etaSeconds = estimateEtaSeconds(distKm, input.speed ?? 25);

      pubPipeline.publish(
        REDIS_KEYS.orderTrackChannel(String(row.id)),
        JSON.stringify({
          type: 'location_update',
          order_id: String(row.id),
          rider_id: riderId,
          status: row.status,
          location: { lat: input.lat, lng: input.lng },
          eta_seconds: etaSeconds,
          timestamp: new Date(nowMs).toISOString(),
        })
      );
    }
    await pubPipeline.exec();
  }
}

async function pruneOfflineRiders() {
  const cutoff = Date.now() - config.riderOfflineThresholdMs;
  const staleIds = await redis.zrangebyscore(REDIS_KEYS.ridersLastSeen, '-inf', cutoff);
  if (staleIds.length === 0) return 0;

  const pipeline = redis.pipeline();
  pipeline.zrem(REDIS_KEYS.ridersGeo, ...staleIds);
  pipeline.zrem(REDIS_KEYS.ridersLastSeen, ...staleIds);
  await pipeline.exec();
  return staleIds.length;
}

async function getRiderPendingOffers(riderId) {
  const res = await pool.query(
    `SELECT id AS offer_id, order_id
     FROM dispatch_offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId]
  );
  return res.rows.map((r) => ({
    offer_id: String(r.offer_id),
    order_id: String(r.order_id),
  }));
}

async function acceptDispatchOffer(riderId, offerId) {
  const accepted = await withTransaction(async (client) => {
    const offerRes = await client.query(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED', responded_at = NOW()
       WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > NOW()
       RETURNING *`,
      [offerId, riderId]
    );

    if (offerRes.rows.length === 0) {
      const checkRes = await client.query(
        `SELECT status, expires_at FROM dispatch_offers WHERE id = $1 AND rider_id = $2`,
        [offerId, riderId]
      );
      if (checkRes.rows.length === 0) {
        throw new AppError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found for this rider');
      }
      const existing = checkRes.rows[0];
      if (existing.status === 'EXPIRED' || new Date(existing.expires_at).getTime() <= Date.now()) {
        throw new AppError(410, 'OFFER_EXPIRED', 'Dispatch offer has expired');
      }
      throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already ${existing.status}`);
    }

    const offer = offerRes.rows[0];
    const orderId = String(offer.order_id);

    const orderRes = await client.query(
      `UPDATE orders
       SET rider_id = $1, assigned_at = NOW()
       WHERE id = $2 AND rider_id IS NULL AND status = 'READY'
       RETURNING *`,
      [riderId, orderId]
    );

    if (orderRes.rows.length === 0) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned or is no longer READY');
    }

    const riderRes = await client.query(
      `UPDATE riders
       SET active_orders_count = active_orders_count + 1, updated_at = NOW()
       WHERE actor_id = $1 AND active_orders_count < capacity
       RETURNING *`,
      [riderId]
    );

    if (riderRes.rows.length === 0) {
      throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider has reached maximum concurrent order capacity');
    }

    await client.query(
      `UPDATE dispatch_offers
       SET status = 'CANCELLED', responded_at = NOW()
       WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [orderId, offerId]
    );

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, 'READY', 'READY', $2, 'rider', $3::jsonb)`,
      [orderId, riderId, JSON.stringify({ event: 'rider_assigned', offer_id: offerId })]
    );

    return {
      offerId: String(offer.id),
      orderId,
      riderId,
      pickupLat: Number(orderRes.rows[0].pickup_lat),
      pickupLng: Number(orderRes.rows[0].pickup_lng),
      activeOrdersCount: Number(riderRes.rows[0].active_orders_count),
      capacity: Number(riderRes.rows[0].capacity),
    };
  });

  await redis.sadd(REDIS_KEYS.riderActiveOrders(riderId), accepted.orderId);

  const meta = await redis.hgetall(REDIS_KEYS.riderMeta(riderId));
  let etaSeconds = null;
  let riderLocation = null;
  if (meta && meta.lat && meta.lng) {
    const lat = parseFloat(meta.lat);
    const lng = parseFloat(meta.lng);
    riderLocation = { lat, lng };
    etaSeconds = estimateEtaSeconds(haversineKm(lat, lng, accepted.pickupLat, accepted.pickupLng));
  }

  await redis.publish(
    REDIS_KEYS.orderTrackChannel(accepted.orderId),
    JSON.stringify({
      type: 'rider_assigned',
      order_id: accepted.orderId,
      rider_id: riderId,
      location: riderLocation,
      eta_seconds: etaSeconds,
      timestamp: new Date().toISOString(),
    })
  );

  return {
    accepted: true,
    offer_id: accepted.offerId,
    order_id: accepted.orderId,
    rider_id: accepted.riderId,
    active_orders_count: accepted.activeOrdersCount,
    capacity: accepted.capacity,
  };
}

module.exports = {
  updateRiderLocation,
  pruneOfflineRiders,
  getRiderPendingOffers,
  acceptDispatchOffer,
};
