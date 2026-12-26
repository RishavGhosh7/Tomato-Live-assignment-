# Tomato Live — Order Dispatch & Live Tracking Backend Implementation Plan

## Goal Description
Build **Tomato Live**, a production-grade backend for real-time food order dispatch, high-frequency rider location ingestion, live customer tracking with dynamic ETA, signed payment webhooks, and grounded AI support.

The system is designed around **one deployable Node.js + TypeScript (Fastify) service** with clean modular boundaries, backed by **PostgreSQL** (transactional state, idempotency, dispatch offers, payment events) and **Redis + BullMQ** (GEO spatial index, 5s location ingestion pipeline, 60s offline detection, async dispatch queue, 30s offer timeout jobs, and Pub/Sub for SSE live tracking).

---

## Architecture Overview

```mermaid
flowchart LR
    C[Customer / Restaurant / Rider / Admin] -->|HTTP + JWT| API[Fastify API + Rate Limiter]
    P[Mock Payment Provider] -->|Signed HMAC Webhook| API
    C -->|SSE GET /api/orders/:id/track| API

    API -->|Transactional State & Locks| PG[(PostgreSQL)]
    API -->|GEOADD / ZADD / Pipeline| R[(Redis)]
    API -->|Enqueue Dispatch / Timeout Jobs| Q[BullMQ Queue]

    W[Async Dispatch Worker] -->|Consume Jobs| Q
    W -->|GEOSEARCH Nearest Riders| R
    W -->|Create Offer & Lock| PG
    W -->|Publish Order / Location Events| R
    R -->|Pub/Sub| API

    API -->|Tool Calls + Grounded Data| AI[AI Support - Gemini API / Fallback]
```

### Key Design Decisions & Trade-offs
1. **Preventing Double Assignment & Capacity Overflow**:
   - `POST /api/riders/:id/offers/:offerId/accept` executes a single PostgreSQL transaction with row-level locks:
     1. Lock and claim the offer: `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $offerId AND rider_id = $riderId AND status = 'PENDING' AND expires_at > NOW() RETURNING *`.
     2. Lock and assign the order: `UPDATE orders SET rider_id = $riderId, assigned_at = NOW() WHERE id = $orderId AND rider_id IS NULL AND status = 'READY' RETURNING *`.
     3. Atomically increment rider capacity: `UPDATE riders SET active_orders_count = active_orders_count + 1 WHERE id = $riderId AND active_orders_count < capacity RETURNING *`.
   - If any step affects 0 rows, the transaction rolls back and returns `409 Conflict` (or `410 Gone` if expired). Under parallel dispatch or concurrent accepts, PostgreSQL row locks guarantee **zero double assignments** and **strict capacity enforcement**.
2. **Late Acceptance After 30s Timeout**:
   - Every offer has an `expires_at = NOW() + 30s` timestamp in PostgreSQL and a delayed BullMQ timeout job scheduled for `30_000ms`.
   - If the rider accepts after 30s, `expires_at > NOW()` fails inside the DB transaction even if the BullMQ timeout job hasn't run yet. The timeout job marks `PENDING` offers as `EXPIRED` and enqueues the next nearest eligible rider (skipping riders who already declined/timed out for this order).
3. **Scaling Location Writes (5s Pings)**:
   - `POST /api/riders/:id/location` **never writes to PostgreSQL**. It executes a single pipelined Redis batch:
     - `GEOADD riders:geo <lng> <lat> <riderId>`
     - `HSET rider:meta:<riderId> lat <lat> lng <lng> updated_at <ts>`
     - `ZADD riders:last_seen <unix_ms> <riderId>`
     - Look up `SMEMBERS rider:active_orders:<riderId>` and `PUBLISH order:track:<orderId> <payload>` for live SSE subscribers.
   - A background sweeper (every 10s) removes riders from `riders:geo` whose `riders:last_seen` score is older than 60 seconds, and nearest-rider queries also verify `ZSCORE riders:last_seen` is within 60s.

---

## Proposed Changes

### 1. Project Foundation & Infrastructure
#### [NEW] [package.json](file:///Users/rishavghosh/Desktop/Tomato/package.json)
- Dependencies: `fastify`, `@fastify/swagger`, `@fastify/swagger-ui`, `@fastify/rate-limit`, `@fastify/cors`, `pg`, `ioredis`, `bullmq`, `zod`, `jsonwebtoken`, `@google/genai`, `dotenv`.
- Dev dependencies: `typescript`, `tsx`, `vitest`, `@types/node`, `@types/pg`, `@types/jsonwebtoken`.
- Scripts: `dev`, `build`, `start`, `test`, `test:integration`, `simulate`.

#### [NEW] [tsconfig.json](file:///Users/rishavghosh/Desktop/Tomato/tsconfig.json)
- Strict TypeScript configuration targeting Node 22 (`ES2022`, `NodeNext` or `CommonJS` for clean `tsx`/`tsc` builds).

#### [NEW] [.env.example](file:///Users/rishavghosh/Desktop/Tomato/.env.example)
- `PORT=3000`
- `DATABASE_URL=postgres://tomato:tomato@localhost:5432/tomato`
- `REDIS_URL=redis://localhost:6379`
- `JWT_SECRET=dev-jwt-secret-change-in-prod`
- `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
- `ENABLE_EVAL_HOOKS=true`
- `RUN_WORKER=true`
- `GEMINI_API_KEY=` (optional; deterministic tool-grounded fallback used when unset)

#### [NEW] [docker-compose.yml](file:///Users/rishavghosh/Desktop/Tomato/docker-compose.yml) & [Dockerfile](file:///Users/rishavghosh/Desktop/Tomato/Dockerfile)
- PostgreSQL 16 + Redis 7 services with healthchecks, plus multi-stage Node 22 production `Dockerfile` for Render/Railway/Fly.io deployment.

---

### 2. Database Schema & Migrations
#### [NEW] [src/db/schema.sql](file:///Users/rishavghosh/Desktop/Tomato/src/db/schema.sql) & [src/db/pool.ts](file:///Users/rishavghosh/Desktop/Tomato/src/db/pool.ts)
- Tables:
  - `actors`: `id (UUID PK)`, `role (customer | restaurant | rider | admin)`, `name`, `lat`, `lng`, `created_at`
  - `riders`: `actor_id (UUID PK FK)`, `capacity (INT DEFAULT 2)`, `active_orders_count (INT DEFAULT 0)`, `is_online (BOOLEAN DEFAULT true)`
  - `orders`: `id (UUID PK)`, `customer_id`, `restaurant_id`, `rider_id (NULLABLE)`, `status (PLACED | ACCEPTED | READY | PICKED_UP | DELIVERED | CANCELLED)`, `payment_status (PENDING | SUCCEEDED | FAILED)`, `total (NUMERIC)`, `pickup_lat`, `pickup_lng`, `dropoff_lat`, `dropoff_lng`, `idempotency_key (UNIQUE per customer)`, `request_hash`, `delay_reason`, `placed_at`, `accepted_at`, `ready_at`, `picked_up_at`, `delivered_at`, `cancelled_at`
  - `order_events`: `id`, `order_id`, `from_status`, `to_status`, `actor_id`, `actor_role`, `metadata (JSONB)`, `created_at`
  - `dispatch_offers`: `id (UUID PK)`, `order_id`, `rider_id`, `status (PENDING | ACCEPTED | EXPIRED | REJECTED | CANCELLED)`, `attempt_number`, `expires_at`, `responded_at`, `created_at`
  - `payment_events`: `event_id (TEXT PK)`, `order_id`, `event_type`, `amount`, `processed_at`
- Auto-run idempotent `CREATE TABLE IF NOT EXISTS` migration on startup so deployment to Render/Railway/Fly.io works out of the box with zero manual migration steps.

---

### 3. Core Platform: Auth, Validation, Error Format, Rate Limiting, OpenAPI
#### [NEW] [src/plugins/auth.ts](file:///Users/rishavghosh/Desktop/Tomato/src/plugins/auth.ts)
- JWT verification & role-based guard (`customer`, `restaurant`, `rider`, `admin`).
- Consistent error envelope across all endpoints:
  ```json
  {
    "error": {
      "code": "INVALID_TRANSITION",
      "message": "Cannot transition order from PLACED to READY",
      "details": {}
    }
  }
  ```
#### [NEW] [src/plugins/rateLimit.ts](file:///Users/rishavghosh/Desktop/Tomato/src/plugins/rateLimit.ts)
- Bonus feature: Redis-backed `@fastify/rate-limit` protecting API endpoints (with high burst allowance for `/api/riders/:id/location` and `/api/eval/actors` so the 100-rider/300-order simulator is never throttled).
#### [NEW] [src/app.ts](file:///Users/rishavghosh/Desktop/Tomato/src/app.ts) & [src/server.ts](file:///Users/rishavghosh/Desktop/Tomato/src/server.ts)
- Registers Swagger/OpenAPI at `/docs`, CORS, rate-limiting, global Zod/AppError handler, and all route modules.

---

### 4. Order State Machine & Idempotency (M2)
#### [NEW] [src/modules/orders/orders.service.ts](file:///Users/rishavghosh/Desktop/Tomato/src/modules/orders/orders.service.ts) & [orders.routes.ts](file:///Users/rishavghosh/Desktop/Tomato/src/modules/orders/orders.routes.ts)
- `POST /api/orders`:
  - Requires `Idempotency-Key` header. If `(customer_id, idempotency_key)` exists with matching payload hash, returns the existing order (`200`/`201`); if payload differs, returns `409 Conflict`.
  - Creates order in `PLACED` state with `payment_status = 'PENDING'` and `total`. Returns Order JSON (`id`, `status`, `total`, etc.).
- `POST /api/orders/:id/status`:
  - Enforces legal state machine transitions:
    - `PLACED -> ACCEPTED` (restaurant/admin only; **requires `payment_status === 'SUCCEEDED'`** per M6)
    - `ACCEPTED -> READY` (restaurant/admin only; **enqueues BullMQ dispatch job** — never dispatches inside HTTP handler)
    - `READY -> PICKED_UP` (assigned rider/admin only)
    - `PICKED_UP -> DELIVERED` (assigned rider/admin only; decrements rider's `active_orders_count` and removes from `rider:active_orders:<riderId>` in Redis)
    - `PLACED | ACCEPTED -> CANCELLED` (customer/restaurant/admin; cancels any active offers)
  - Publishes status change to Redis `order:track:<orderId>` for real-time SSE clients.
- `GET /api/orders/:id`: Returns full order JSON (`id`, `status`, `total`, `payment_status`, `rider_id`, timestamps, ETA if assigned).

---

### 5. Rider Location Ingestion & Offline Detection (M3)
#### [NEW] [src/modules/riders/riders.service.ts](file:///Users/rishavghosh/Desktop/Tomato/src/modules/riders/riders.service.ts) & [riders.routes.ts](file:///Users/rishavghosh/Desktop/Tomato/src/modules/riders/riders.routes.ts)
- `POST /api/riders/:id/location`:
  - Validates `lat`, `lng` (and optional `heading`, `speed`).
  - Pipelined Redis write (`GEOADD`, `HSET`, `ZADD riders:last_seen`).
  - If rider has active assigned orders (`rider:active_orders:<riderId>`), computes updated Haversine ETA (assuming city speed ~25 km/h or observed speed) to dropoff/pickup and publishes `location_update` event to `order:track:<orderId>`.
- Background sweeper every 10s: `ZRANGEBYSCORE riders:last_seen -inf (now - 60000)` -> `ZREM riders:geo` + `ZREM riders:last_seen` so riders silent for >60s go offline automatically.
- `GET /api/riders/:id/offers`:
  - Exact test hook contract: returns `{"offers": [{"offer_id", "order_id"}]}` for active `PENDING` offers (`expires_at > NOW()`).

---

### 6. Async Dispatch Worker & Concurrency Safety (M4)
#### [NEW] [src/modules/dispatch/dispatch.worker.ts](file:///Users/rishavghosh/Desktop/Tomato/src/modules/dispatch/dispatch.worker.ts)
- BullMQ queue `dispatch-queue` with two job types:
  1. `dispatch-order`:
     - Checks order is still `READY` and `rider_id IS NULL`.
     - Queries Redis `GEOSEARCH riders:geo FROMLONLAT <lng> <lat> BYRADIUS 10 km ASC COUNT 25` (expanding radius if needed).
     - Filters candidates: `last_seen >= now - 60s`, `active_orders_count < capacity`, and not already offered/expired for this `order_id`.
     - Creates `dispatch_offers` row (`PENDING`, `expires_at = NOW() + 30s`), schedules `offer-timeout` delayed job for 30s.
     - If no riders are currently available, re-queues `dispatch-order` with a short backoff (e.g., 3s) up to max retries.
  2. `offer-timeout`:
     - Marks `dispatch_offers` row `EXPIRED` if still `PENDING`.
     - Enqueues `dispatch-order` to offer to the next nearest eligible rider.
- `POST /api/riders/:id/offers/:offerId/accept`:
  - Runs the atomic PostgreSQL transaction described in Architecture Overview.
  - Updates Redis `SADD rider:active_orders:<riderId> <orderId>` and publishes `rider_assigned` + initial ETA to `order:track:<orderId>`.

---

### 7. Realtime Tracking & ETA (M5)
#### [NEW] [src/modules/tracking/tracking.routes.ts](file:///Users/rishavghosh/Desktop/Tomato/src/modules/tracking/tracking.routes.ts)
- `GET /api/orders/:id/track` (SSE):
  - Auth-checked (customer who owns order, assigned rider, restaurant, or admin).
  - Sends initial snapshot (`status`, `rider_location`, `eta_seconds`).
  - Subscribes to Redis Pub/Sub channel `order:track:<orderId>` and streams `order_status`, `rider_assigned`, and `location_update` events in real time.
  - Sends heartbeat comments every 15s and cleans up Redis subscription on client disconnect.

---

### 8. Signed Payment Webhooks (M6)
#### [NEW] [src/modules/payments/payments.routes.ts](file:///Users/rishavghosh/Desktop/Tomato/src/modules/payments/payments.routes.ts)
- `POST /api/payments/webhook`:
  - Captures exact raw request body (`addContentTypeParser` / rawBuffer).
  - Parses `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
  - Verifies timestamp freshness (e.g., within 300s) and constant-time `crypto.timingSafeEqual` against `PAYMENT_WEBHOOK_SECRET` (`whsec_aiopen_r2_test`). Rejects forged/stale signatures with `401`.
  - Inside DB transaction, inserts into `payment_events (event_id, ...)` with `ON CONFLICT DO NOTHING` for idempotency. If duplicate, returns `200 { received: true, duplicate: true }` without re-applying side effects.
  - On `payment.succeeded`, updates `orders.payment_status = 'SUCCEEDED'` (unlocking `PLACED -> ACCEPTED`).

---

### 9. Grounded AI Support (M7)
#### [NEW] [src/modules/support/support.service.ts](file:///Users/rishavghosh/Desktop/Tomato/src/modules/support/support.service.ts) & [support.routes.ts](file:///Users/rishavghosh/Desktop/Tomato/src/modules/support/support.routes.ts)
- `POST /api/support/ask`:
  - Accepts `{ order_id, question }` (authenticated customer/ops/admin).
  - Uses real tool-calling (`get_order_status`, `get_dispatch_history`, `get_rider_location_and_eta`) backed by PostgreSQL + Redis.
  - Classifies delay reason deterministically for ops: `ON_TIME`, `PAYMENT_PENDING`, `RESTAURANT_PREP_DELAY`, `NO_AVAILABLE_RIDERS`, `OFFER_TIMEOUT_RETRIES`, `RIDER_TRANSIT_DELAY`.
  - Uses Gemini (`@google/genai`) with function-calling when `GEMINI_API_KEY` is set, or a deterministic grounded synthesizer when no key is present—guaranteeing it **never invents a status** and always returns `{ answer, delay_classification, grounded_data }`.

---

### 10. Eval Test Hook, Integration Tests & 100-Rider/300-Order Simulator (G1, G2)
#### [NEW] [src/modules/eval/eval.routes.ts](file:///Users/rishavghosh/Desktop/Tomato/src/modules/eval/eval.routes.ts)
- `POST /api/eval/actors` (enabled when `ENABLE_EVAL_HOOKS=true`):
  - Creates `n` riders (with `capacity: rider_capacity`), `n` restaurants, `n` customers in PostgreSQL, seeds rider locations near `near: {lat, lng}` in Redis GEO + `riders:last_seen`, mints JWTs, and returns exact contract:
    `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`.
#### [NEW] [tests/integration/dispatch.test.ts](file:///Users/rishavghosh/Desktop/Tomato/tests/integration/dispatch.test.ts) & [tests/integration/api.test.ts](file:///Users/rishavghosh/Desktop/Tomato/tests/integration/api.test.ts)
- Vitest integration tests covering:
  - Parallel dispatch races (20 concurrent accepts on 1 offer -> exactly 1 succeeds, 19 get `409`).
  - Capacity enforcement (1 rider with `capacity: 2` receiving 3 concurrent offers -> max 2 assigned).
  - Late acceptance after 30s timeout.
  - State machine illegal transitions & `Idempotency-Key` replay/conflict.
  - Payment webhook forged signature, replay/duplicate event, and `PLACED -> ACCEPTED` gating.
  - AI support grounded answers & delay classification.
#### [NEW] [scripts/simulate.ts](file:///Users/rishavghosh/Desktop/Tomato/scripts/simulate.ts)
- Spawns 100 moving riders (pinging every 5s) and 300 orders via `/api/eval/actors`, pays via signed webhook, transitions `ACCEPTED -> READY`, polls/accepts offers, and verifies **0 double assignments**, **0 capacity violations**, and **100% completion**.

---

### 11. Documentation & Deployment
#### [NEW] [README.md](file:///Users/rishavghosh/Desktop/Tomato/README.md) & [ARCHITECTURE.md](file:///Users/rishavghosh/Desktop/Tomato/ARCHITECTURE.md)
- `README.md`: Setup, `.env.example` guide, test logins/eval hook usage, SSE/WebSocket tracking docs, feature status checklist, AI usage log.
- `ARCHITECTURE.md`: System & sequence Mermaid diagrams, PostgreSQL + Redis data model, concurrency & scaling trade-offs.

---

## Verification Plan

### Automated Tests
1. Start local PostgreSQL & Redis (`docker compose up -d` or local services).
2. Run unit & integration test suite:
   ```bash
   npm test
   ```
3. Run the 100-rider / 300-order concurrency simulator against the running server:
   ```bash
   npm run simulate
   ```
4. Verify TypeScript build:
   ```bash
   npm run build
   ```

### Manual Verification
- Open `http://localhost:3000/docs` (and the live deployed URL in an incognito window) to verify OpenAPI documentation.
- Verify `POST /api/eval/actors`, `POST /api/payments/webhook` with `whsec_aiopen_r2_test`, `GET /api/orders/:id/track` SSE stream, and `POST /api/support/ask`.
