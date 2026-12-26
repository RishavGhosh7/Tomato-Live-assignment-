# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for real-time order dispatch, high-frequency rider location ingestion, live customer tracking via SSE, signed payment webhooks, and tool-grounded AI support.

## Stack
- **API & Realtime Gateway**: Node.js 22, JavaScript, Fastify (`@fastify/swagger`, `@fastify/rate-limit`)
- **Transactional Store**: PostgreSQL 16 (orders, state transitions, idempotency keys, dispatch offers, payment events)
- **Spatial Index, Pub/Sub & Queue**: Redis 7 + BullMQ (GEO spatial queries, 5s location pipeline, 60s offline pruning, async dispatch worker)
- **AI Support**: Google Gemini (`@google/genai`) with deterministic tool-grounded fallback when `GEMINI_API_KEY` is unset

---

## Quick Start

### 1. Start PostgreSQL & Redis
```bash
docker compose up -d postgres redis
```

### 2. Configure Environment
```bash
cp .env.example .env
```
Key variables in `.env.example`:
- `DATABASE_URL`: PostgreSQL connection string
- `REDIS_URL`: Redis connection string
- `JWT_SECRET`: Secret for signing/verifying actor JWTs
- `PAYMENT_WEBHOOK_SECRET`: `whsec_aiopen_r2_test`
- `ENABLE_EVAL_HOOKS`: `true` (enables `POST /api/eval/actors`)
- `RUN_WORKER`: `true` (runs BullMQ dispatch worker in-process)
- `GEMINI_API_KEY`: Optional; if omitted, `/api/support/ask` uses the deterministic tool-grounded engine

### 3. Install & Run
```bash
npm install
npm run dev
```
OpenAPI docs are available at `http://localhost:3000/docs`.

---

## API & Realtime Contract

| Endpoint | Method | Auth | Description |
| :--- | :--- | :--- | :--- |
| `/docs` | `GET` | Public | Swagger / OpenAPI documentation |
| `/health` | `GET` | Public | PostgreSQL & Redis healthcheck |
| `/api/eval/actors` | `POST` | Eval Flag | Provision test riders, restaurants, customers + JWTs |
| `/api/orders` | `POST` | `customer`, `admin` | Create order (requires `Idempotency-Key` header) |
| `/api/orders/:id` | `GET` | Owner / Assigned / `admin` | Fetch order JSON + live rider location & ETA |
| `/api/orders/:id/status` | `POST` | Role-scoped | Transition state (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, or `CANCELLED`) |
| `/api/orders/:id/track` | `GET` | Owner / Assigned / `admin` | **SSE** stream (`snapshot`, `order_status`, `rider_assigned`, `location_update`) |
| `/api/riders/:id/location` | `POST` | `rider`, `admin` | High-frequency GPS ping (`lat`, `lng`, `speed`, `heading`) |
| `/api/riders/:id/offers` | `GET` | `rider`, `admin` | List active pending offers (`{ offers: [{ offer_id, order_id }] }`) |
| `/api/riders/:id/offers/:offerId/accept` | `POST` | `rider`, `admin` | Atomically accept offer within 30s window |
| `/api/payments/webhook` | `POST` | `X-Signature` HMAC | Idempotent payment webhook (`t=<unix>,v1=<hmac>`) |
| `/api/support/ask` | `POST` | Authenticated | Grounded AI support + ops delay classification |

### Live Tracking (SSE)
Connect with `Authorization: Bearer <jwt>` or `?token=<jwt>`:
```bash
curl -N -H "Authorization: Bearer <CUSTOMER_JWT>" http://localhost:3000/api/orders/<ORDER_ID>/track
```
Events emitted:
- `snapshot`: initial order status, rider location, and `eta_seconds`
- `order_status`: emitted on every legal state transition
- `rider_assigned`: emitted when a rider accepts an offer
- `location_update`: emitted on every rider GPS ping with updated `eta_seconds`

### Test Logins
Use `POST /api/eval/actors` (when `ENABLE_EVAL_HOOKS=true`) to generate fresh actors and JWTs on demand:
```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders": 2, "restaurants": 1, "customers": 1, "near": {"lat": 12.9716, "lng": 77.5946}, "rider_capacity": 2}'
```

---

## Testing & Simulator
```bash
# Unit + Integration tests
npm test

# 100 moving riders + 300 orders concurrency simulator (with server running)
npm run simulate
```

---

## Feature Status
- [x] **M1**: JWT auth, role guards (`customer`, `restaurant`, `rider`, `admin`), Zod validation, consistent `{ error: { code, message } }` format, OpenAPI `/docs`
- [x] **M2**: Order state machine, cancellation rules, `Idempotency-Key` deduplication & conflict detection
- [x] **M3**: Pipelined Redis GEO + `riders:last_seen` location store, 60s offline pruning
- [x] **M4**: Async BullMQ dispatch worker, 30s offer timeouts, atomic PostgreSQL double-assignment & capacity locks
- [x] **M5**: SSE live tracking (`GET /api/orders/:id/track`) with dynamic Haversine ETA
- [x] **M6**: HMAC-SHA256 `X-Signature` verification, replay window, idempotent `payment_events`, payment-gated `ACCEPTED` transition
- [x] **M7**: Tool-grounded AI support (`POST /api/support/ask`) with ops delay classification
- [x] **G1 & G2**: Dispatch race integration tests + 100-rider / 300-order simulator
- [x] **Bonus**: Redis-backed rate limiting (`@fastify/rate-limit`)

## AI Usage Log
- Architecture planning, JavaScript/Fastify module scaffolding, integration test authoring, and documentation were assisted by Antigravity (Google DeepMind coding assistant), with all concurrency locks, state machine rules, and test contracts verified locally.
