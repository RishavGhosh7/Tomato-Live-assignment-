const { z } = require('zod');
const { config } = require('../../config');
const { withTransaction } = require('../../db/pool');
const { signToken } = require('../../plugins/auth');
const { redis, REDIS_KEYS } = require('../../redis/client');
const { AppError } = require('../../utils/errors');

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

function jitterCoord(base, maxOffset = 0.004) {
  return base + (Math.random() - 0.5) * 2 * maxOffset;
}

async function evalRoutes(app) {
  if (!config.enableEvalHooks) {
    return;
  }

  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval'],
        summary: 'Automated test hook to provision riders, restaurants, and customers near a coordinate',
      },
    },
    async (request, reply) => {
      const parsed = evalActorsSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid eval actors payload', parsed.error.flatten());
      }

      const { riders: riderCount, restaurants: restCount, customers: custCount, near, rider_capacity } =
        parsed.data;

      const created = await withTransaction(async (client) => {
        const riders = [];
        const restaurants = [];
        const customers = [];

        for (let i = 0; i < riderCount; i++) {
          const lat = jitterCoord(near.lat);
          const lng = jitterCoord(near.lng);
          const actorRes = await client.query(
            `INSERT INTO actors (role, name, lat, lng) VALUES ('rider', $1, $2, $3) RETURNING id`,
            [`eval-rider-${i + 1}`, lat, lng]
          );
          const id = String(actorRes.rows[0].id);
          await client.query(
            `INSERT INTO riders (actor_id, capacity, active_orders_count, is_online) VALUES ($1, $2, 0, true)`,
            [id, rider_capacity]
          );
          riders.push({ id, token: signToken(id, 'rider'), capacity: rider_capacity, lat, lng });
        }

        for (let i = 0; i < restCount; i++) {
          const lat = jitterCoord(near.lat, 0.002);
          const lng = jitterCoord(near.lng, 0.002);
          const actorRes = await client.query(
            `INSERT INTO actors (role, name, lat, lng) VALUES ('restaurant', $1, $2, $3) RETURNING id`,
            [`eval-restaurant-${i + 1}`, lat, lng]
          );
          const id = String(actorRes.rows[0].id);
          restaurants.push({ id, token: signToken(id, 'restaurant') });
        }

        for (let i = 0; i < custCount; i++) {
          const lat = jitterCoord(near.lat, 0.005);
          const lng = jitterCoord(near.lng, 0.005);
          const actorRes = await client.query(
            `INSERT INTO actors (role, name, lat, lng) VALUES ('customer', $1, $2, $3) RETURNING id`,
            [`eval-customer-${i + 1}`, lat, lng]
          );
          const id = String(actorRes.rows[0].id);
          customers.push({ id, token: signToken(id, 'customer') });
        }

        return { riders, restaurants, customers };
      });

      if (created.riders.length > 0) {
        const nowMs = Date.now();
        const pipeline = redis.pipeline();
        for (const r of created.riders) {
          pipeline.geoadd(REDIS_KEYS.ridersGeo, r.lng, r.lat, r.id);
          pipeline.hset(REDIS_KEYS.riderMeta(r.id), {
            lat: String(r.lat),
            lng: String(r.lng),
            speed: '25',
            heading: '0',
            updated_at: String(nowMs),
          });
          pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, r.id);
        }
        await pipeline.exec();
      }

      return reply.status(201).send({
        riders: created.riders.map(({ id, token, capacity }) => ({ id, token, capacity })),
        restaurants: created.restaurants,
        customers: created.customers,
      });
    }
  );
}

module.exports = { evalRoutes };
