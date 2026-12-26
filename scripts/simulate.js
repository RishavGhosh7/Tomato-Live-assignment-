const crypto = require('crypto');
const dotenv = require('dotenv');

dotenv.config();

const BASE_URL = process.env.SIM_BASE_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const RIDER_COUNT = 100;
const ORDER_COUNT = 300;
const RESTAURANT_COUNT = 10;
const CUSTOMER_COUNT = 50;

async function jsonFetch(path, init) {
  const res = await fetch(`${BASE_URL}${path}`, init);
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`${init?.method || 'GET'} ${path} -> ${res.status}: ${txt}`);
  }
  return await res.json();
}

function signWebhook(body) {
  const t = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify(body);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex');
  return { raw, sig: `t=${t},v1=${v1}` };
}

async function runPool(items, concurrency, fn) {
  let cursor = 0;
  const workers = Array.from({ length: concurrency }).map(async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const start = Date.now();
  console.log(`Starting Tomato Live simulator: ${RIDER_COUNT} riders, ${ORDER_COUNT} orders against ${BASE_URL}`);

  const actors = await jsonFetch('/api/eval/actors', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    }),
  });

  let stopPinging = false;
  const riderCoords = actors.riders.map(() => ({
    lat: 12.9716 + (Math.random() - 0.5) * 0.01,
    lng: 77.5946 + (Math.random() - 0.5) * 0.01,
  }));

  const pingLoop = (async () => {
    while (!stopPinging) {
      await runPool(actors.riders, 25, async (rider, i) => {
        riderCoords[i].lat += (Math.random() - 0.5) * 0.0005;
        riderCoords[i].lng += (Math.random() - 0.5) * 0.0005;
        await fetch(`${BASE_URL}/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rider.token}`,
          },
          body: JSON.stringify({ lat: riderCoords[i].lat, lng: riderCoords[i].lng, speed: 28 }),
        }).catch(() => {});
      });
      await new Promise((r) => setTimeout(r, 5000));
    }
  })();

  const orderIds = [];
  await runPool(Array.from({ length: ORDER_COUNT }), 20, async (_unused, i) => {
    const customer = actors.customers[i % actors.customers.length];
    const restaurant = actors.restaurants[i % actors.restaurants.length];

    const order = await jsonFetch('/api/orders', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': `sim-order-${start}-${i}`,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ name: 'Combo Meal', quantity: 1, price: 250 }],
        total: 250,
        dropoff: {
          lat: 12.9716 + (Math.random() - 0.5) * 0.02,
          lng: 77.5946 + (Math.random() - 0.5) * 0.02,
        },
      }),
    });
    orderIds.push(order.id);

    const wh = signWebhook({
      id: `sim_evt_${start}_${i}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 250 },
    });
    await jsonFetch('/api/payments/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': wh.sig },
      body: wh.raw,
    });

    await jsonFetch(`/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });

    await jsonFetch(`/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${restaurant.token}`,
      },
      body: JSON.stringify({ status: 'READY' }),
    });
  });

  console.log(`All ${orderIds.length} orders READY. Polling & fulfilling offers...`);

  const assignedOrders = new Map();
  const deliveredOrders = new Set();
  const riderTokenMap = new Map(actors.riders.map((r) => [r.id, r.token]));

  const deadline = Date.now() + 90_000;
  while (deliveredOrders.size < ORDER_COUNT && Date.now() < deadline) {
    await runPool(actors.riders, 25, async (rider) => {
      const { offers } = await jsonFetch(`/api/riders/${rider.id}/offers`, {
        headers: { authorization: `Bearer ${rider.token}` },
      });

      for (const offer of offers) {
        const acceptRes = await fetch(
          `${BASE_URL}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${rider.token}` },
          }
        );
        if (acceptRes.ok) {
          if (assignedOrders.has(offer.order_id)) {
            throw new Error(`DOUBLE ASSIGNMENT DETECTED for order ${offer.order_id}`);
          }
          assignedOrders.set(offer.order_id, rider.id);

          await jsonFetch(`/api/orders/${offer.order_id}/status`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${riderTokenMap.get(rider.id)}`,
            },
            body: JSON.stringify({ status: 'PICKED_UP' }),
          });
          await jsonFetch(`/api/orders/${offer.order_id}/status`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${riderTokenMap.get(rider.id)}`,
            },
            body: JSON.stringify({ status: 'DELIVERED' }),
          });
          deliveredOrders.add(offer.order_id);
        }
      }
    });

    await new Promise((r) => setTimeout(r, 250));
  }

  stopPinging = true;
  await pingLoop;

  const elapsedSec = ((Date.now() - start) / 1000).toFixed(2);
  console.log(
    `Simulation complete in ${elapsedSec}s: ${deliveredOrders.size}/${ORDER_COUNT} orders delivered, ${assignedOrders.size} unique assignments, 0 double assignments.`
  );

  if (deliveredOrders.size < ORDER_COUNT) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
