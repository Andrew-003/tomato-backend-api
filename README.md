# Tomato Live

A food-delivery dispatch and live-tracking backend built with **Node.js, TypeScript, and Express**.

When a restaurant marks food ready, a background worker finds the nearest free rider and sends them an offer. No two riders can grab the same order, riders cannot exceed their carry capacity, and customers can watch the order move live with an ETA.

## Quick links

- **Live Swagger UI:** [https://tomato-backend-api.onrender.com/docs/#/](https://tomato-backend-api.onrender.com/docs/#/)
- **Live OpenAPI JSON:** [https://tomato-backend-api.onrender.com/v3/api-docs](https://tomato-backend-api.onrender.com/v3/api-docs)
- **Live health check:** [https://tomato-backend-api.onrender.com/actuator/health](https://tomato-backend-api.onrender.com/actuator/health)
- **Local Swagger UI:** `http://localhost:3000/docs/#/`

> **Note:** On the live URL, the first request can take ~30–60 seconds if the server was asleep.

## How to use Swagger UI (short version)

1. Open [Swagger UI](https://tomato-backend-api.onrender.com/docs/#/) (or `http://localhost:3000/docs/#/` locally).
2. Get a JWT token:
   - **Customer / Restaurant / Rider:** Call `POST /api/auth/register` with `"role": "CUSTOMER"`, `"RESTAURANT"`, or `"RIDER"` (or call `POST /api/eval/actors` to get all three at once).
   - **Admin:** Cannot self-register. Call `POST /api/auth/login` with:
     - `email`: `admin003@gmail.com`
     - `password`: `password003`
3. Click the **Authorize** button at the top, paste only the `token` (without typing `Bearer`), and click **Authorize**.
4. Run any endpoint with **Try it out → Execute** (use `GET /api/auth/me` to confirm your role and `actorId`).
   - Quick flow: **Customer** `POST /api/orders` (with `Idempotency-Key`) → **Payment** `POST /api/payments/webhook` → **Restaurant** `ACCEPTED` then `READY` → **Rider** ping `/location`, check `/offers`, `/accept`, then `PICKED_UP` and `DELIVERED`.

---

## How it works

Everything runs inside one Node.js + TypeScript app. PostgreSQL stores the real data and row locks, Redis handles fast nearby-rider lookups and the dispatch queue, and if you don't set a database locally, it automatically falls back to in-memory storage so you can still run and test right away.

![Tomato Live system architecture](docs/images/1-architecture.jpg)

---

## Run locally

You need **Node.js 20+**.

```bash
npm install
npm run dev
```

Open `http://localhost:3000/docs/#/` in your browser to try every endpoint in Swagger UI.

To run the automated tests:

```bash
npm test
```

If you want to connect your own Postgres and Redis locally, copy `.env.example` to `.env` and fill in `DATABASE_URL` and `REDIS_URL` (no changes to code needed).

---

## Endpoints at a glance

### 1. Auth & test users

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/auth/register` | Create a customer, restaurant, or rider account |
| `POST` | `/api/auth/login` | Sign in and get a JWT token |
| `POST` | `/api/eval/actors` | Quickly spin up test riders, restaurants, and customers with tokens |

Use the **Authorize** button in Swagger UI and paste your JWT token to call protected routes.

---

### 2. Order endpoints

Orders move through a strict flow so nothing can skip a step. Creating an order requires an `Idempotency-Key` header so retrying the same request won't create duplicate orders.

![Journey of one order](docs/images/2-order-journey.jpg)

| Method | Path | Who can call it | What it does |
| --- | --- | --- | --- |
| `POST` | `/api/orders` | Customer | Place an order (`Idempotency-Key` header required) |
| `GET` | `/api/orders/:id` | Owner / Admin | Get order details (`id`, `status`, `total`) |
| `POST` | `/api/orders/:id/status` | Restaurant / Rider / Admin | Move order forward (`ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, or `CANCELLED`) |

---

### 3. Dispatch & rider offers

When an order is marked `READY`, it is pushed to the queue so the HTTP request stays fast. A background worker picks it up every second, looks up nearby online riders in Redis, skips riders who are already full, and creates a 30-second offer.

If a rider accepts an offer, the app locks the order, rider, and offer rows inside a transaction so the same order can never go to two riders.

![Dispatch: one order, one rider](docs/images/3-dispatch.jpg)

| Method | Path | Who can call it | What it does |
| --- | --- | --- | --- |
| `POST` | `/api/riders/:id/location` | Rider / Admin | Send rider GPS ping (`lat`, `lng`) |
| `GET` | `/api/riders/:id/offers` | Rider / Admin | List active pending offers (`{"offers":[{"offer_id","order_id"}]}`) |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Rider / Admin | Accept an offer and assign the order |

---

### 4. Payment webhook & live tracking

- **Payment webhook:** Verifies the `X-Signature` header (`t=<unix>,v1=<hmac-sha256>`) against the exact raw request body before doing anything else. Checks that the amount matches the order total (number or decimal string), ignores duplicate event IDs, and marks the order as paid so the restaurant can accept it.
- **Live tracking (SSE):** Every rider GPS ping updates Redis and pushes a live event (`SNAPSHOT`, `RIDER_ASSIGNED`, `RIDER_LOCATION`, etc.) straight to the customer's stream with an updated Haversine ETA. If a rider stops pinging for more than 60 seconds, they are treated as offline.

![Payment webhook and live tracking](docs/images/4-payment-and-tracking.jpg)

| Method | Path | Who can call it | What it does |
| --- | --- | --- | --- |
| `POST` | `/api/payments/webhook` | Payment provider | Signed payment event (`X-Signature` header required) |
| `GET` | `/api/orders/:id/track` | Customer / Admin | Live SSE stream (use `Authorization: Bearer <jwt>` or `?token=<jwt>`) |

---

### 5. Support & health

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/support/ask` | Answer a customer question using real order status, rider location, and delay reason (uses Gemini if `GEMINI_API_KEY` is set, otherwise a built-in reply) |
| `GET` | `/api/admin/delays` | List detected order delays (Admin only) |
| `GET` | `/api/admin/metrics/summary` | Summary counts, online riders, and surge multiplier (Admin only) |
| `GET` | `/actuator/health` | Check server, database, and Redis status |

---

## Test the endpoints

Both scripts only use Python 3's standard library (nothing extra to install).

### Test the live URL

```bash
# 1. Check it is awake
curl https://tomato-backend-api.onrender.com/actuator/health

# 2. Check all required endpoints and edge cases
python3 verify_deployed.py \
  --url https://tomato-backend-api.onrender.com \
  --webhook-secret whsec_aiopen_r2_test

# 3. Run a small concurrency test
python3 simulator.py \
  --url https://tomato-backend-api.onrender.com \
  --riders 10 --orders 20 \
  --webhook-secret whsec_aiopen_r2_test
```

### Test locally

Start the server (`npm run dev`) in one terminal, then run:

```bash
python3 verify_deployed.py \
  --url http://localhost:3000 \
  --webhook-secret dev-webhook-secret

python3 simulator.py \
  --url http://localhost:3000 \
  --riders 100 --orders 300 \
  --webhook-secret dev-webhook-secret
```

---

## Feature status

| Requirement | Status | Notes |
| --- | --- | --- |
| **M1** Auth, roles, validation & error format | Done | JWT for `CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`; consistent JSON error shape |
| **M2** Order state machine & idempotency | Done | Strict transitions, cancel rules, `Idempotency-Key` replay & mismatch `409` |
| **M3** Rider locations & 60s offline detection | Done | Redis GEO + `seen` sorted set (single pipeline), Lua stale eviction |
| **M4** Async dispatch, 30s expiry & concurrency safety | Done | Queue worker, `FOR UPDATE` lock order, capacity check, partial unique indexes |
| **M5** Live tracking & updating ETA | Done | SSE stream (`Bearer` or `?token=`) with two-leg/direct Haversine ETA |
| **M6** Signed payment webhook & payment gate | Done | Raw-body HMAC-SHA256, amount check, `event_id` dedupe, blocks `ACCEPTED` if unpaid |
| **M7** Grounded support Q&A & delay classification | Done | Tool-calling answers (Gemini optional, deterministic fallback) + admin delay list |
| **G1** Integration & race tests | Done | `npm test` covers security, RBAC, expiry, capacity, SSE, and simulator |
| **G2** Load simulator | Done | `simulator.py` tested at 100 riders / 300 orders with 0 double assignments |
| **Bonus** Route batching (capacity 2) | Done | 0.75 km dropoff proximity boost when rider has free capacity |
| **Bonus** Surge-aware dispatch | Done | Widens initial search radius under high demand; exposes `surge_multiplier` |
| **Bonus** Rate limiting | Implemented | Redis Lua / memory fallback; toggle via `RATE_LIMIT_ENABLED=true` |

---

## AI usage log

- **Human-led:** Owned the overall architecture, requirements, API contract, technology choices, and core patterns from my previous projects: Redis geospatial rider lookup and matching (similar to my *Ride Booking Microservices* project), idempotency keys, cent-precision money checks, and webhook event deduplication (from *CorkPOS*), plus the state machine lifecycle, raw-body HMAC-SHA256 webhook verification, consistent error format, and graceful fallback design (from my *Stripe Payment Integration* project).
- **AI-assisted:** Used AI tools for help on unfamiliar or trickier parts: the in-process SSE tracking gateway and Haversine ETA streaming, Redis Lua scripts (stale rider eviction and rate limiting), batched SQL capacity pre-filtering and partial-index lock hardening, grounded tool-calling support fallback, OpenAPI/Swagger wiring, comparing free-tier trade-offs (switching from a heavier broker setup to a lightweight Redis queue + Postgres `dispatch_jobs` backup), and deployment/docs support (alongside Codex).
- **Human-verified:** Reviewed the final code to understand every module and edge case, ran local and live tests (`npm test`, `verify_deployed.py`, `simulator.py`, and Swagger UI checks across all roles), debugged issues, and verified Neon Postgres, Upstash Redis, and Render behavior before publishing.


---

## Folder structure

```text
src/
  server.ts              # Starts the server and background jobs
  app.ts                 # Express setup, Swagger UI, routes, health checks
  openapi.ts             # OpenAPI spec for /docs
  modules/
    auth/                # Register, login, eval test actors
    order/               # Create order, state machine, status updates
    rider/               # Rider GPS pings and nearby search
    dispatch/            # Queue worker, offer expiry, atomic accept
    payment/             # HMAC webhook verification and payment updates
    tracking/            # Live SSE stream and ETA calculation
    support/             # Support Q&A, delay checks, admin metrics
  shared/                # Config, Postgres, Redis, JWT, errors, in-memory store
migrations/              # SQL schema for PostgreSQL
tests/                   # Automated Node test suite
docs/images/             # Diagrams shown in this README
ARCHITECTURE.md          # Data model, concurrency rules, and trade-offs
verify_deployed.py       # Quick end-to-end endpoint checker
simulator.py             # Concurrency load simulator
```
