const { Worker } = require('bullmq');
const { config } = require('../../config');
const { pool, withTransaction } = require('../../db/pool');
const { redis, REDIS_KEYS } = require('../../redis/client');
const { pruneOfflineRiders } = require('../riders/riders.service');
const {
  DISPATCH_QUEUE_NAME,
  enqueueDispatchOrder,
  enqueueOfferTimeout,
} = require('./dispatch.queue');

async function findNearestEligibleRiders(pickupLat, pickupLng, radiusKm) {
  const raw = await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    pickupLng,
    pickupLat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    100
  );

  if (raw.length === 0) return [];

  const cutoff = Date.now() - config.riderOfflineThresholdMs;
  const pipeline = redis.pipeline();
  for (const id of raw) {
    pipeline.zscore(REDIS_KEYS.ridersLastSeen, id);
  }
  const scores = await pipeline.exec();

  const onlineIds = [];
  for (let i = 0; i < raw.length; i++) {
    const scoreStr = scores?.[i]?.[1];
    if (scoreStr && Number(scoreStr) >= cutoff) {
      onlineIds.push(raw[i]);
    }
  }
  return onlineIds;
}

async function handleDispatchOrder(orderId, attempt) {
  const orderRes = await pool.query(
    `SELECT id, status, rider_id, pickup_lat, pickup_lng FROM orders WHERE id = $1`,
    [orderId]
  );
  if (orderRes.rows.length === 0) return;

  const order = orderRes.rows[0];
  if (order.status !== 'READY' || order.rider_id !== null) {
    return;
  }

  const activeOfferRes = await pool.query(
    `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
    [orderId]
  );
  if (activeOfferRes.rows.length > 0) {
    return;
  }

  let candidateIds = await findNearestEligibleRiders(
    Number(order.pickup_lat),
    Number(order.pickup_lng),
    config.dispatchRadiusKm
  );

  if (candidateIds.length === 0) {
    candidateIds = await findNearestEligibleRiders(
      Number(order.pickup_lat),
      Number(order.pickup_lng),
      50
    );
  }

  let selectedRiderId = null;
  if (candidateIds.length > 0) {
    const eligibleRes = await pool.query(
      `SELECT r.actor_id,
              r.capacity,
              r.active_orders_count,
              (
                SELECT COUNT(*)::int
                FROM dispatch_offers d
                WHERE d.rider_id = r.actor_id
                  AND d.status = 'PENDING'
                  AND d.expires_at > NOW()
              ) AS pending_offers
       FROM riders r
       WHERE r.actor_id = ANY($1::uuid[])
         AND r.is_online = true
         AND r.active_orders_count < r.capacity
         AND NOT EXISTS (
           SELECT 1 FROM dispatch_offers d2
           WHERE d2.order_id = $2
             AND d2.rider_id = r.actor_id
             AND d2.status IN ('PENDING', 'EXPIRED', 'REJECTED')
         )`,
      [candidateIds, orderId]
    );

    const eligibleMap = new Map();
    for (const row of eligibleRes.rows) {
      eligibleMap.set(String(row.actor_id), {
        capacity: Number(row.capacity),
        active: Number(row.active_orders_count),
        pending: Number(row.pending_offers),
      });
    }

    for (const cid of candidateIds) {
      const info = eligibleMap.get(cid);
      if (info && info.active + info.pending < info.capacity) {
        selectedRiderId = cid;
        break;
      }
    }

    if (!selectedRiderId) {
      for (const cid of candidateIds) {
        if (eligibleMap.has(cid)) {
          selectedRiderId = cid;
          break;
        }
      }
    }
  }

  if (!selectedRiderId) {
    await pool.query(
      `UPDATE orders SET delay_reason = 'NO_AVAILABLE_RIDERS' WHERE id = $1 AND rider_id IS NULL`,
      [orderId]
    );
    if (attempt < 30) {
      await enqueueDispatchOrder(orderId, 2000, attempt + 1);
    }
    return;
  }

  const offer = await withTransaction(async (client) => {
    const check = await client.query(
      `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );
    if (check.rows.length === 0 || check.rows[0].status !== 'READY' || check.rows[0].rider_id !== null) {
      return null;
    }

    const expiresAt = new Date(Date.now() + config.dispatchOfferTtlMs);
    const ins = await client.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt_number, expires_at)
       VALUES ($1, $2, 'PENDING', $3, $4)
       RETURNING id, order_id, rider_id, expires_at`,
      [orderId, selectedRiderId, attempt, expiresAt]
    );
    return ins.rows[0];
  });

  if (!offer) return;

  await enqueueOfferTimeout(String(offer.id), orderId, config.dispatchOfferTtlMs);
}

async function handleOfferTimeout(offerId, orderId) {
  const res = await pool.query(
    `UPDATE dispatch_offers
     SET status = 'EXPIRED', responded_at = NOW()
     WHERE id = $1 AND status = 'PENDING'
     RETURNING attempt_number`,
    [offerId]
  );

  if (res.rows.length === 0) return;

  const attemptNumber = Number(res.rows[0].attempt_number);
  await pool.query(
    `UPDATE orders SET delay_reason = 'OFFER_TIMEOUT_RETRIES' WHERE id = $1 AND rider_id IS NULL`,
    [orderId]
  );

  await enqueueDispatchOrder(orderId, 0, attemptNumber + 1);
}

function startDispatchWorker() {
  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.data.type === 'dispatch-order') {
        await handleDispatchOrder(job.data.orderId, job.data.attempt ?? 1);
      } else if (job.data.type === 'offer-timeout') {
        await handleOfferTimeout(job.data.offerId, job.data.orderId);
      }
    },
    {
      connection: { url: config.redisUrl },
      concurrency: 20,
    }
  );

  const pruneInterval = setInterval(() => {
    pruneOfflineRiders().catch((err) => {
      console.error('Failed to prune offline riders:', err);
    });
  }, 10000);

  return {
    worker,
    pruneInterval,
    close: async () => {
      clearInterval(pruneInterval);
      await worker.close();
    },
  };
}

module.exports = { startDispatchWorker };
