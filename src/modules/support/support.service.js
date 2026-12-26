const { GoogleGenAI, Type } = require('@google/genai');
const { config } = require('../../config');
const { pool } = require('../../db/pool');
const { redis, REDIS_KEYS } = require('../../redis/client');
const { AppError } = require('../../utils/errors');
const { estimateEtaSeconds, haversineKm } = require('../../utils/geo');

async function toolGetOrderStatus(orderId) {
  const res = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  if (res.rows.length === 0) return null;
  const r = res.rows[0];
  return {
    id: String(r.id),
    customer_id: String(r.customer_id),
    restaurant_id: String(r.restaurant_id),
    rider_id: r.rider_id ? String(r.rider_id) : null,
    status: String(r.status),
    payment_status: String(r.payment_status),
    total: Number(r.total),
    delay_reason: r.delay_reason ? String(r.delay_reason) : null,
    placed_at: new Date(r.placed_at).toISOString(),
    accepted_at: r.accepted_at ? new Date(r.accepted_at).toISOString() : null,
    ready_at: r.ready_at ? new Date(r.ready_at).toISOString() : null,
    assigned_at: r.assigned_at ? new Date(r.assigned_at).toISOString() : null,
    picked_up_at: r.picked_up_at ? new Date(r.picked_up_at).toISOString() : null,
    delivered_at: r.delivered_at ? new Date(r.delivered_at).toISOString() : null,
    pickup_lat: Number(r.pickup_lat),
    pickup_lng: Number(r.pickup_lng),
    dropoff_lat: Number(r.dropoff_lat),
    dropoff_lng: Number(r.dropoff_lng),
  };
}

async function toolGetDispatchHistory(orderId) {
  const offersRes = await pool.query(
    `SELECT id, rider_id, status, attempt_number, expires_at, responded_at, created_at
     FROM dispatch_offers WHERE order_id = $1 ORDER BY attempt_number ASC, created_at ASC`,
    [orderId]
  );
  const eventsRes = await pool.query(
    `SELECT from_status, to_status, actor_role, created_at
     FROM order_events WHERE order_id = $1 ORDER BY created_at ASC`,
    [orderId]
  );
  return {
    offers: offersRes.rows.map((o) => ({
      offer_id: String(o.id),
      rider_id: String(o.rider_id),
      status: String(o.status),
      attempt_number: Number(o.attempt_number),
    })),
    expired_offer_count: offersRes.rows.filter((o) => o.status === 'EXPIRED').length,
    pending_offer_count: offersRes.rows.filter((o) => o.status === 'PENDING').length,
    events: eventsRes.rows,
  };
}

async function toolGetRiderLocationAndEta(order) {
  if (!order.rider_id) {
    return { assigned: false, location: null, eta_seconds: null };
  }
  const meta = await redis.hgetall(REDIS_KEYS.riderMeta(order.rider_id));
  if (!meta || !meta.lat || !meta.lng) {
    return { assigned: true, rider_id: order.rider_id, location: null, eta_seconds: null };
  }
  const lat = parseFloat(meta.lat);
  const lng = parseFloat(meta.lng);
  const speed = meta.speed ? parseFloat(meta.speed) : 25;
  const destLat = order.status === 'READY' ? order.pickup_lat : order.dropoff_lat;
  const destLng = order.status === 'READY' ? order.pickup_lng : order.dropoff_lng;
  const etaSeconds =
    order.status === 'READY' || order.status === 'PICKED_UP'
      ? estimateEtaSeconds(haversineKm(lat, lng, destLat, destLng), speed)
      : null;

  return {
    assigned: true,
    rider_id: order.rider_id,
    location: { lat, lng, updated_at: meta.updated_at ? Number(meta.updated_at) : null },
    eta_seconds: etaSeconds,
  };
}

function classifyDelayReason(order, dispatchHistory) {
  const now = Date.now();
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return 'ON_TIME';
  }
  if (order.status === 'PLACED' && order.payment_status !== 'SUCCEEDED') {
    return 'PAYMENT_PENDING';
  }
  if (order.status === 'ACCEPTED' && order.accepted_at) {
    const prepMs = now - new Date(order.accepted_at).getTime();
    if (prepMs > 15 * 60 * 1000) return 'RESTAURANT_PREP_DELAY';
  }
  if (order.status === 'READY' && !order.rider_id) {
    if (dispatchHistory.expired_offer_count > 0 || order.delay_reason === 'OFFER_TIMEOUT_RETRIES') {
      return 'OFFER_TIMEOUT_RETRIES';
    }
    if (order.delay_reason === 'NO_AVAILABLE_RIDERS' || dispatchHistory.offers.length === 0) {
      return 'NO_AVAILABLE_RIDERS';
    }
  }
  if (order.rider_id && order.assigned_at) {
    const transitMs = now - new Date(order.assigned_at).getTime();
    if (transitMs > 20 * 60 * 1000) return 'RIDER_TRANSIT_DELAY';
  }
  return 'ON_TIME';
}

function buildDeterministicAnswer(order, dispatchHistory, riderInfo, delayClassification) {
  const parts = [`Order ${order.id} is currently in status ${order.status} (payment: ${order.payment_status}).`];

  if (riderInfo.assigned) {
    parts.push(`Rider ${riderInfo.rider_id} is assigned.`);
    if (riderInfo.eta_seconds !== null) {
      const mins = Math.max(1, Math.round(riderInfo.eta_seconds / 60));
      parts.push(`Estimated arrival is ~${mins} min (${riderInfo.eta_seconds}s).`);
    }
  } else if (order.status === 'READY') {
    parts.push(
      `No rider has accepted yet (${dispatchHistory.pending_offer_count} pending offer(s), ${dispatchHistory.expired_offer_count} expired offer(s)).`
    );
  }

  if (delayClassification !== 'ON_TIME') {
    parts.push(`Ops delay classification: ${delayClassification}.`);
  }

  return parts.join(' ');
}

const supportToolDeclarations = [
  {
    name: 'get_order_status',
    description: 'Fetch real-time order status, payment status, and timestamps from PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: { order_id: { type: Type.STRING } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_dispatch_history',
    description: 'Fetch dispatch offer attempts, timeouts, and order status event history.',
    parameters: {
      type: Type.OBJECT,
      properties: { order_id: { type: Type.STRING } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_location_and_eta',
    description: 'Fetch the assigned rider live GPS coordinates and estimated ETA in seconds from Redis.',
    parameters: {
      type: Type.OBJECT,
      properties: { order_id: { type: Type.STRING } },
      required: ['order_id'],
    },
  },
];

async function askSupport(orderId, question, actorId, actorRole) {
  const order = await toolGetOrderStatus(orderId);
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const authorized =
    actorRole === 'admin' ||
    (actorRole === 'customer' && order.customer_id === actorId) ||
    (actorRole === 'restaurant' && order.restaurant_id === actorId) ||
    (actorRole === 'rider' && order.rider_id === actorId);

  if (!authorized) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  const dispatchHistory = await toolGetDispatchHistory(orderId);
  const riderInfo = await toolGetRiderLocationAndEta(order);
  const delayClassification = classifyDelayReason(order, dispatchHistory);

  let answer = buildDeterministicAnswer(order, dispatchHistory, riderInfo, delayClassification);
  let modelUsed = 'deterministic-tool-grounded';

  if (config.geminiApiKey) {
    try {
      const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
      const prompt = [
        `You are Tomato Live AI Support. Answer the user's question ONLY using the tool outputs below.`,
        `NEVER invent an order status, ETA, or rider location. If data is null, state that clearly.`,
        `Order ID: ${orderId}`,
        `User Question: ${question}`,
        `Tool get_order_status: ${JSON.stringify(order)}`,
        `Tool get_dispatch_history: ${JSON.stringify(dispatchHistory)}`,
        `Tool get_rider_location_and_eta: ${JSON.stringify(riderInfo)}`,
        `Ops delay classification: ${delayClassification}`,
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: prompt,
        config: {
          tools: [{ functionDeclarations: supportToolDeclarations }],
          temperature: 0.1,
        },
      });

      if (response.text && response.text.trim().length > 0) {
        answer = response.text.trim();
        modelUsed = 'gemini-2.5-flash';
      }
    } catch (err) {
      console.warn('Gemini API fallback triggered:', err.message);
    }
  }

  return {
    order_id: order.id,
    status: order.status,
    answer,
    delay_classification: delayClassification,
    model: modelUsed,
    grounded_data: {
      payment_status: order.payment_status,
      rider_id: order.rider_id,
      eta_seconds: riderInfo.eta_seconds,
      rider_location: riderInfo.location,
      pending_offers: dispatchHistory.pending_offer_count,
      expired_offers: dispatchHistory.expired_offer_count,
    },
  };
}

module.exports = { classifyDelayReason, askSupport };
