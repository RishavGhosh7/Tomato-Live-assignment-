# Tomato Live — Architecture & Design

## System Diagram

```mermaid
flowchart TB
    subgraph Clients
        CUST[Customer App / SSE]
        REST[Restaurant POS]
        RIDER[Rider App - 5s GPS]
        PAY[Payment Provider]
    end

    subgraph "Tomato Live Service (Node.js + Fastify)"
        API[HTTP API + Rate Limiter + JWT]
        SSE[SSE Tracking Gateway]
        WORKER[BullMQ Dispatch Worker]
        AI[AI Support Engine]
    end

    subgraph Storage
        PG[(PostgreSQL 16)]
        REDIS[(Redis 7: GEO + ZSET + Pub/Sub + BullMQ)]
    end

    CUST -->|POST /api/orders, /support/ask| API
    CUST -->|GET /api/orders/:id/track| SSE
    REST -->|POST /api/orders/:id/status| API
    RIDER -->|POST /api/riders/:id/location| API
    RIDER -->|POST /offers/:offerId/accept| API
    PAY -->|POST /api/payments/webhook| API

    API --> PG
    API --> REDIS
    API -->|Enqueue dispatch-order| REDIS
    WORKER -->|Consume jobs & schedule 30s timeouts| REDIS
    WORKER -->|GEOSEARCH nearest online riders| REDIS
    WORKER -->|Create PENDING offers| PG
    REDIS -->|Pub/Sub order:track:<id>| SSE
    API --> AI
    AI -->|Read-only tool calls| PG
    AI -->|Read-only location/ETA| REDIS
```

---

## Data Model

### PostgreSQL (Source of Truth)
- `actors (id, role, name, lat, lng, created_at)`
- `riders (actor_id, capacity, active_orders_count, is_online, updated_at)`
- `orders (id, customer_id, restaurant_id, rider_id, status, payment_status, total, items, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, idempotency_key, request_hash, delay_reason, placed_at, accepted_at, ready_at, assigned_at, picked_up_at, delivered_at, cancelled_at)`
- `order_events (id, order_id, from_status, to_status, actor_id, actor_role, metadata, created_at)`
- `dispatch_offers (id, order_id, rider_id, status, attempt_number, expires_at, responded_at, created_at)`
- `payment_events (event_id, order_id, event_type, amount, processed_at)`

### Redis (Ephemeral High-Frequency State)
- `riders:geo` (GEO): Spatial index of online riders.
- `riders:last_seen` (ZSET): Unix ms timestamp of last ping per rider for O(log N) 60s offline pruning.
- `rider:meta:<riderId>` (HASH): Latest `lat`, `lng`, `speed`, `heading`, `updated_at`.
- `rider:active_orders:<riderId>` (SET): Active order IDs assigned to the rider for instant location fan-out.
- `order:track:<orderId>` (Pub/Sub): Real-time event bus for SSE subscribers.

---

## Key Engineering Trade-offs

### 1. Preventing Double Assignment & Capacity Overflow
All offer acceptances execute a single PostgreSQL transaction:
1. `UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > NOW()`
2. `UPDATE orders SET rider_id = $1 WHERE id = $2 AND rider_id IS NULL AND status = 'READY'`
3. `UPDATE riders SET active_orders_count = active_orders_count + 1 WHERE actor_id = $1 AND active_orders_count < capacity`

Row-level locks in PostgreSQL guarantee that even under 20+ concurrent requests or parallel dispatch workers, at most one rider claims an order and no rider exceeds `capacity`.

### 2. Late Acceptance After 30s Timeout
Each offer stores `expires_at = NOW() + 30s` and schedules a delayed BullMQ `offer-timeout` job at `+30s`. Even if the BullMQ job is delayed by a few milliseconds, the SQL `expires_at > NOW()` guard rejects late acceptances with `410 OFFER_EXPIRED`, while the timeout job marks the offer `EXPIRED` and enqueues the next nearest eligible rider.

### 3. Scaling Location Writes (5s Pings)
5-second GPS pings never touch PostgreSQL. Each ping executes a single pipelined Redis batch (`GEOADD`, `HSET`, `ZADD`, `SMEMBERS`), followed by `PUBLISH` only for riders currently carrying active orders. A 10s background sweeper prunes riders from `riders:geo` whose `riders:last_seen` timestamp is older than 60s.
