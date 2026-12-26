# Tomato Live (Node.js + TypeScript)

Lightweight, production-ready backend for **Tomato Live** food-delivery dispatch and live SSE tracking — designed to stay fast, reliable, and well within the free tiers of **Render + Neon (PostgreSQL) + Upstash (Redis TLS)**.

## Architecture

One clean modular monolith (`src/modules/*`) with strict concurrency guarantees:

- **PostgreSQL (`pg`) — Neon free tier tuned**:
  - Small pool (`PG_POOL_MAX=5`), `keepAlive`, `statement_timeout=5000ms`, auto-SSL (`sslmode=require` / `neon.tech`), cold-start init retries.
  - Idempotent schema auto-applied on boot from `migrations/001_init.sql`.
  - Concurrency invariants enforced at DB level:
    - `idempotency_records` primary key `(customer_id, idempotency_key)` + payload hash check
    - `processed_webhooks` unique `event_id` with atomic `INSERT ... ON CONFLICT DO NOTHING`
    - Partial unique index `uq_rider_offers_one_pending_per_order` (`WHERE status = 'PENDING'`)
    - Partial unique index `uq_rider_assignments_active_order` (`WHERE status = 'ACTIVE'`)
    - Strict row-lock order: `orders` → `riders` → `rider_offers` (`SELECT ... FOR UPDATE`)
    - Durable `dispatch_jobs` table + startup recovery sweep so Render sleep/restarts never lose orders
- **Redis (`ioredis`) — Upstash free tier tuned**:
  - Auto-TLS for `rediss://`, `enableOfflineQueue: false` (fail-fast instead of leaking memory during outages).
  - Command-minimized operations (zero `KEYS` scans):
    - Rider ping: **1 pipeline** (2 commands: `GEOADD` + `ZADD`)
    - Nearest riders: **2 commands** (`GEOSEARCH` + batched `ZMSCORE`)
    - Stale eviction: **1 Lua script** (removes offline riders >60s from both `ZSET` and `GEO`)
    - Rate limiting: **1 Lua script** (`INCR` + conditional `EXPIRE`)
  - Graceful fallback: if Redis is down or unset, location lookups fall back to PostgreSQL/memory and `/actuator/health` reports `DEGRADED` without crashing.
- **Zero-setup local/preview mode**: When `DATABASE_URL` is omitted, runs on an atomic in-memory store with identical API semantics.

## API Contract

- `POST /api/orders` (requires `Idempotency-Key` header; returns `201` or `200` with `X-Idempotency-Replayed: true`)
- `POST /api/orders/:id/status` (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus cancellation rules)
- `GET /api/orders/:id` & `GET /api/orders`
- `GET /api/orders/:id/track` (**SSE `text/event-stream`** with `SNAPSHOT`, `ORDER_*`, `PAYMENT_SUCCEEDED`, `RIDER_ASSIGNED`, `RIDER_LOCATION`, and two-leg pre-pickup ETA)
- `POST /api/riders/:id/location` (high-frequency GPS pings; silent >60s goes offline)
- `GET /api/riders/:id/offers` → `{"offers":[{"offer_id","order_id"}]}`
- `POST /api/riders/:id/offers/:offerId/accept` (atomic single-winner assignment + capacity enforcement)
- `POST /api/payments/webhook` (verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret,"<t>.<raw-body>")>` on raw bytes before JSON parsing or DB access)
- `POST /api/eval/actors` (env-gated by `EVAL_ENABLED`, returns `404` when disabled)
- `POST /api/support/ask` (grounded order lookup + delay classification; uses Gemini tool calling when `GEMINI_API_KEY` is set, deterministic fallback otherwise)
- `GET /api/admin/delays` & `GET /api/admin/metrics/summary` (`ADMIN` role)
- `GET /docs` & `GET /v3/api-docs` (OpenAPI 3.0.3)
- `GET /actuator/health`, `GET /actuator/info`, `GET /actuator/metrics`

## Render + Neon + Upstash Deployment

1. **Neon**: Create a free Postgres database, copy the pooled connection string with `?sslmode=require`.
2. **Upstash**: Create a free Redis database, copy the `rediss://...` TLS URL.
3. **Render**: Deploy from this repo using `render.yaml` (Docker runtime, free tier, health check `/actuator/health`).
4. Set required secrets in Render Dashboard:

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | Prod | *(empty = memory)* | Neon Postgres URL (`?sslmode=require`) |
| `REDIS_URL` | Recommended | *(empty = fallback)* | Upstash Redis TLS URL (`rediss://...`) |
| `JWT_SECRET` | Prod | *(ephemeral dev)* | Random 32+ char signing secret |
| `PAYMENT_WEBHOOK_SECRET` | Prod | *(dev default)* | HMAC secret (set to `whsec_aiopen_r2_test` for eval harness) |
| `EVAL_ENABLED` | Test/Eval | `true` in dev, `false` in prod | Gates `POST /api/eval/actors` |
| `PG_POOL_MAX` | Optional | `5` | Safe pool cap for Neon free tier |
| `PG_STATEMENT_TIMEOUT_MS` | Optional | `5000` | Prevents runaway queries |
| `RATE_LIMIT_ENABLED` | Optional | `false` | Enables Redis Lua / memory rate limiter |
| `TRACKING_MAX_EMITTERS` | Optional | `200` | Caps concurrent SSE connections |
| `GEMINI_API_KEY` | Optional | *(empty)* | Enables Gemini tool calling on `/api/support/ask` |

### Free-tier limits & cold-start behavior
- **Render free** sleeps after 15 min idle (~20–40s wake). Node 22-alpine boots far faster and uses ~60–120 MB RSS (well below the 512 MB cap; `--max-old-space-size=384`).
- **Neon free** scales to zero (~1s first query). Startup migration retries up to 4 times with backoff.
- **Upstash free** bills per command. Avoid calling `/actuator/health` excessively beyond Render's health check; rider pings use 1 pipeline (2 cmds), geo search uses 2 cmds, and eviction uses 1 Lua script.

## Local Development & Verification

```bash
# Quick in-memory run (zero dependencies)
npm install
npm run dev

# Full local stack (Postgres 16 + Redis 7 + app)
docker compose up --build

# Run automated tests & build checks
npm test
npm run lint
npm run build

# Run load simulator (100 riders / 300 orders)
python3 simulator.py --url http://127.0.0.1:3000 --riders 100 --orders 300 --webhook-secret dev-webhook-secret
```
