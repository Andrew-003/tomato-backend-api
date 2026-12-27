# Architecture — Tomato Live

Tomato Live is a single-deployable **Node.js + TypeScript (Express 5)** backend built for fast order dispatch, strict concurrency safety, and live customer tracking inside a lightweight 512 MB container.

## 1. System Diagram

![Tomato Live system architecture](docs/images/1-architecture.jpg)

Core components inside one process:
- **Order API & state machine (`src/modules/order/`):** Handles idempotent order creation, role-checked transitions, and cancellation rules.
- **Payment webhook (`src/modules/payment/`):** Verifies HMAC-SHA256 on raw HTTP bytes before parsing JSON or touching the DB, checks exact amount match, and deduplicates event IDs.
- **Rider location service (`src/modules/rider/`):** Stores GPS pings in a single Redis pipeline (`GEOADD` + `ZADD`), evicts riders silent >60s with a Lua script, and queries nearest riders via `GEOSEARCH` + batched `ZMSCORE`.
- **Async dispatch worker (`src/modules/dispatch/`):** Runs every second outside the HTTP request lifecycle. Drains `tomato:dispatch:queue` (`LPUSH`/`RPOP`) with PostgreSQL `dispatch_jobs` as the durable retry backup.
- **Live tracking & ETA (`src/modules/tracking/`):** In-process SSE stream manager (`clientsByOrderId`, max 200 streams, 15s heartbeat) pushing status and location updates with Haversine ETAs (two-leg before pickup, direct after pickup).
- **Support & delay ops (`src/modules/support/`):** Grounded order Q&A using tool calls (Gemini if `GEMINI_API_KEY` is configured, deterministic fallback otherwise), delay classification, and admin metrics with `surge_multiplier`.

## 2. Data Model (PostgreSQL)

Source of truth lives in `migrations/001_init.sql` (all IDs are UUIDs):

| Table | Purpose | Key constraints / indexes |
| --- | --- | --- |
| `users` | Auth accounts & roles (`CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`) | `UNIQUE (email)` |
| `customers`, `restaurants`, `riders` | Role profiles, coordinates, `max_capacity`, `last_seen_at` | `idx_riders_last_seen` |
| `orders` | Order lifecycle, payment status, totals, delivery coordinates | Indexes on `(customer_id, created_at)`, `(restaurant_id, created_at)`, `(assigned_rider_id, status)`, `status` |
| `order_items` | Line items per order | FK `order_id` (`ON DELETE CASCADE`) |
| `order_status_history` | Audit trail of every status change and actor role | `idx_order_history_order` |
| `idempotency_records` | Saved response + request hash for `POST /api/orders` | `PRIMARY KEY (customer_id, idempotency_key)` |
| `payments` | Payment state per order | `UNIQUE (order_id)` |
| `processed_webhooks` | Deduplication ledger for payment webhooks | `UNIQUE (event_id)` |
| `dispatch_jobs` | Durable queue backup and retry backoff state | `UNIQUE (order_id)`, `idx_dispatch_jobs_due` |
| `rider_offers` | 30-second rider offers (`PENDING`, `ACCEPTED`, `EXPIRED`, `CANCELLED`) | **Partial unique index:** `UNIQUE (order_id) WHERE status = 'PENDING'` |
| `rider_assignments` | Active/completed rider assignments | **Partial unique index:** `UNIQUE (order_id) WHERE status = 'ACTIVE'` |
| `delay_records` | Detected operational delays (`PAYMENT_DELAY`, `RESTAURANT_PREPARATION_DELAY`, `HIGH_DEMAND`, `RIDER_UNAVAILABLE`, `LOCATION_DELAY`) | `idx_delay_records_order_detected` |
| `eval_seed_batches` | Optional cached batches for `POST /api/eval/actors` | `PRIMARY KEY (seed_key)` |

### Redis Keys (Upstash TLS)
- `tomato:riders:geo` — GEO set of online rider coordinates (`GEOADD` / `GEOSEARCH`)
- `tomato:riders:seen` — Sorted set of last-ping epoch timestamps (`ZADD` / `ZMSCORE` / Lua stale eviction)
- `tomato:dispatch:queue` — Dispatch queue (`LPUSH` / `RPOP`)
- `tomato:rl:<bucket>` — Fixed-window counter used when `RATE_LIMIT_ENABLED=true` (1-command Lua script)

## 3. Concurrency & Correctness Guarantees

![Dispatch: one order, one rider](docs/images/3-dispatch.jpg)

1. **Zero double assignment:** Both dispatch and `acceptOffer` acquire row locks in one strict global order (`orders → riders → rider_offers` with `FOR UPDATE`) to prevent deadlocks, re-check active assignments and capacity inside the lock, and rely on PostgreSQL partial unique indexes (`uq_rider_offers_one_pending_per_order`, `uq_rider_assignments_active_order`) as the final database guarantee.
2. **Offer timeout & retry:** Offers expire after 30 seconds. Accepting an expired offer returns `409 OFFER_EXPIRED`. A 1-second expiry sweep flips due offers to `EXPIRED` and re-queues the order for the next nearest rider.
3. **Capacity enforcement:** Before locking, dispatch runs one batched SQL capacity query (also applying a 0.75 km route-batch boost for riders carrying an active order with a dropoff within 3 km). Active assignments + pending offers must remain strictly `< max_capacity`.
4. **Payment-gated lifecycle & idempotency:** Orders cannot move from `PLACED` to `ACCEPTED` until `payment_status === 'SUCCEEDED'`. Retrying `POST /api/orders` with the same `Idempotency-Key` and body returns the original response (`X-Idempotency-Replayed: true`); a mismatched body returns `409`.
5. **Webhook authenticity & replay safety:** Signature verification runs on raw request bytes within a 300-second timestamp window before JSON parsing or DB calls, and `INSERT ... ON CONFLICT (event_id) DO NOTHING` prevents replay processing.

## 4. Key Trade-offs

| Decision | Why | Trade-off |
| --- | --- | --- |
| **Redis List queue + Postgres `dispatch_jobs` instead of Kafka** | Keeps RAM footprint small for a single 512 MB free-tier container while preserving durable retries across restarts. | Lower fan-out/replay flexibility than Kafka; fine for single-city dispatch at this scale. |
| **Redis GEO + Lua eviction instead of DB-only geo scans** | Cuts GPS write cost to 1 pipeline (2 commands) and nearby queries to 2 commands (`GEOSEARCH` + `ZMSCORE`), keeping DB load minimal. | Eventually consistent mirror vs Postgres `riders.last_known_*`; falls back to Postgres automatically if Redis is unavailable. |
| **In-process SSE emitter map instead of Redis pub/sub** | Zero extra Upstash commands per GPS ping and simpler single-instance deployment. | Tied to one app instance; horizontal scaling across multiple containers would add Redis pub/sub or a sticky gateway. |
| **Haversine ETA instead of external routing API** | Fast, deterministic, zero per-request cost or rate limits. | Straight-line distance estimate rather than live traffic routing. |
| **Small Postgres pool (`max: 5`) + batched SQL queries** | Fits serverless Postgres connection limits and avoids N+1 round-trips over the network. | High sustained concurrency relies on fast transactions and short `statement_timeout` (5s). |
| **In-memory fallback when DB/Redis URLs are unset** | Allows instant zero-setup local testing (`npm run dev`, `npm test`). | Non-persistent; production requires PostgreSQL and enforces `JWT_SECRET` / `PAYMENT_WEBHOOK_SECRET`. |
