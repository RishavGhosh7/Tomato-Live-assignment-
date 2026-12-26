import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { buildApp } from '../../src/app';
import { initDb, pool } from '../../src/db/pool';
import { redis, REDIS_KEYS } from '../../src/redis/client';
import { startDispatchWorker } from '../../src/modules/dispatch/dispatch.worker';
import { dispatchQueue } from '../../src/modules/dispatch/dispatch.queue';
import { config } from '../../src/config';
import { pruneOfflineRiders } from '../../src/modules/riders/riders.service';

function signWebhook(body, timestamp = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(body);
  const sig = crypto
    .createHmac('sha256', config.paymentWebhookSecret)
    .update(`${timestamp}.${raw}`)
    .digest('hex');
  return { raw, header: `t=${timestamp},v1=${sig}` };
}

describe('Tomato Live Integration Tests', () => {
  let app;
  let worker;

  beforeAll(async () => {
    await initDb();
    app = await buildApp();
    await app.ready();
    worker = startDispatchWorker();
  });

  afterAll(async () => {
    await worker.close();
    await dispatchQueue.close();
    await app.close();
    await redis.quit();
    await pool.end();
  });

  it('enforces auth, idempotent orders, signed payment webhooks, state machine, and grounded AI support', async () => {
    const actorsRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 13.15, lng: 77.75 },
        rider_capacity: 2,
      },
    });
    expect(actorsRes.statusCode).toBe(201);
    const actors = actorsRes.json();
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];

    const orderPayload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Margherita Pizza', quantity: 1, price: 299 }],
      total: 299,
      dropoff: { lat: 13.16, lng: 77.76 },
    };

    const create1 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': 'idem-key-1',
      },
      payload: orderPayload,
    });
    expect(create1.statusCode).toBe(201);
    const order = create1.json();
    expect(order.status).toBe('PLACED');
    expect(order.total).toBe(299);

    const create2 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': 'idem-key-1',
      },
      payload: orderPayload,
    });
    expect(create2.statusCode).toBe(200);
    expect(create2.json().id).toBe(order.id);

    const createConflict = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': 'idem-key-1',
      },
      payload: { ...orderPayload, total: 999 },
    });
    expect(createConflict.statusCode).toBe(409);

    const acceptBeforePay = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acceptBeforePay.statusCode).toBe(409);
    expect(acceptBeforePay.json().error.code).toBe('PAYMENT_REQUIRED');

    const webhookBody = {
      id: `evt_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 299 },
    };
    const forgedRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': 't=1700000000,v1=deadbeef',
      },
      payload: webhookBody,
    });
    expect(forgedRes.statusCode).toBe(401);

    const signed = signWebhook(webhookBody);
    const payRes1 = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signed.header },
      payload: signed.raw,
    });
    expect(payRes1.statusCode).toBe(200);
    expect(payRes1.json().duplicate).toBe(false);

    const payRes2 = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signed.header },
      payload: signed.raw,
    });
    expect(payRes2.statusCode).toBe(200);
    expect(payRes2.json().duplicate).toBe(true);

    const illegalTransition = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'READY' },
    });
    expect(illegalTransition.statusCode).toBe(409);

    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acceptRes.statusCode).toBe(200);

    const readyRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);

    let offers = [];
    for (let i = 0; i < 30; i++) {
      const offersRes = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      offers = offersRes.json().offers;
      if (offers.some((o) => o.order_id === order.id)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const targetOffer = offers.find((o) => o.order_id === order.id);
    expect(targetOffer).toBeDefined();

    const raceResults = await Promise.all(
      Array.from({ length: 10 }).map(() =>
        app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${targetOffer.offer_id}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        })
      )
    );
    const successes = raceResults.filter((r) => r.statusCode === 200);
    expect(successes.length).toBe(1);

    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 13.155, lng: 77.755, speed: 30 },
    });

    const supportRes = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${customer.token}` },
      payload: { order_id: order.id, question: 'Where is my order?' },
    });
    expect(supportRes.statusCode).toBe(200);
    expect(supportRes.json().status).toBe('READY');
    expect(supportRes.json().grounded_data.rider_id).toBe(rider.id);

    const pickedRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(pickedRes.statusCode).toBe(200);

    const deliveredRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(deliveredRes.statusCode).toBe(200);
  });

  it('prunes riders silent for >60 seconds from Redis GEO', async () => {
    const staleRiderId = crypto.randomUUID();
    await redis.geoadd(REDIS_KEYS.ridersGeo, 77.5946, 12.9716, staleRiderId);
    await redis.zadd(REDIS_KEYS.ridersLastSeen, Date.now() - 65000, staleRiderId);

    const pruned = await pruneOfflineRiders();
    expect(pruned).toBeGreaterThanOrEqual(1);
    const score = await redis.zscore(REDIS_KEYS.ridersGeo, staleRiderId);
    expect(score).toBeNull();
  });
});
