# Tomato Live

Food-dispatch backend: customers order, restaurants accept and prepare,
riders pick up and deliver. Node.js + Express + PostgreSQL + Redis (GEO)
+ BullMQ + JWT, plain JavaScript. See [ARCHITECTURE.md](ARCHITECTURE.md)
for the design in full.

## Live deployment (free tier)

**Live URL: <https://tomato-live-3tnn.onrender.com>** · Swagger UI:
<https://tomato-live-3tnn.onrender.com/docs/> · health:
<https://tomato-live-3tnn.onrender.com/health>

Everything below runs on free plans only, with no card and no paid add-on.

| Piece | Service | Plan / region | Notes |
|-------|---------|---------------|-------|
| Postgres | Supabase | Free · `ap-south-1` (Mumbai) | reached through the **Session pooler** (`aws-1-ap-south-1.pooler.supabase.com:5432`), which answers over IPv4 |
| Redis (GEO + BullMQ) | Render Key Value | Free 25 MB · `maxmemory-policy=noeviction` · Singapore | in-memory only: a restart drops rider positions and queued jobs |
| App (Docker) | Render Web Service | Free 512 MB · Singapore | same region as Key Value so the internal `redis://red-…:6379` URL works; the dispatch worker runs **in-process**, no separate worker service |
| Liveness | cron-job.org | Free | `GET /health` every 5 minutes keeps Render awake |
| Database activity | cron-job.org | Free | `POST /api/eval/actors` with `{}` every 6 hours keeps the free Supabase project from pausing |
| LLM | Groq | Free | `openai/gpt-oss-20b` via the OpenAI-compatible endpoint |

### Settings this deployment uses

| Variable | Value / note |
|----------|--------------|
| `DATABASE_URL` | Supabase **Session pooler** URI, ending **`?sslmode=no-verify`**. This repo pins `pg` 8.23.x, which treats `sslmode=require` as `verify-full`; Supabase's pooler chain is not in Node's trust store, so `require` fails at boot with `self-signed certificate in certificate chain`. Omitting `sslmode` entirely connects **unencrypted**, so the parameter is not optional. |
| `REDIS_URL` | Render Key Value **internal** URL. External URLs need an IP allow-list and TLS. |
| `JWT_SECRET` | 96 hex characters (384 bits), generated for this deployment; not published here. |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` (the repo's documented test secret). |
| `ENABLE_EVAL_HOOKS` | `true` — required for the actor factory and for the 6-hour database keepalive. |
| `OPENAI_API_KEY` | a Groq key (never committed, never in this file). |
| `OPENAI_BASE_URL` | `https://api.groq.com/openai/v1` |
| `OPENAI_MODEL` | `openai/gpt-oss-20b`. `llama-3.3-70b-versatile` was shut down for free Groq keys on 2026-08-16; `openai/gpt-oss-120b` returns `400 tool_use_failed` against this repo's tool schemas (it emits `"order_id": null`, and Groq's strict validator requires a string), so the LLM path would always fall back. gpt-oss-20b emits `"order_id": ""` and completes the loop. |

Deploy order that works: Supabase project → copy the Session pooler URI
→ Render Key Value (same region as the web service, `noeviction`) → Render
Web Service from this repo's `Dockerfile` with the variables above → add
`OPENAI_API_KEY` after the first successful boot → create the two
cron-job.org jobs. Do not set `PORT`; Render injects `10000` and
`src/common/config.js` reads it.

### Test logins (no admin secrets)

There is deliberately **no published admin account** and no admin
password in this repo. `POST /api/auth/register` refuses `role: "admin"`
(`403 FORBIDDEN`) unless the server sets `ALLOW_ADMIN_SIGNUP=true`, and
this deployment does not.

Two ways to get a working identity on the live deployment:

```bash
# 1. Real accounts: any email + password you choose (customer/restaurant/rider)
curl -s -X POST https://tomato-live-3tnn.onrender.com/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"choose-one","role":"customer","name":"You"}'

# 2. Throwaway actors with 7-day JWTs in one call (eval hook is enabled):
curl -s -X POST https://tomato-live-3tnn.onrender.com/api/eval/actors \
  -H 'Content-Type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946}}'
# → {"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}]}
```

Eval actors have random passwords you never see; you use their tokens
directly. They are real rows in the shared database, so treat them as
public test data. A rider, restaurant and customer from one call are
already positioned near each other, which is the fastest way to walk the
whole order flow.

### What is actually working (verified on the live URL, 2026-12-27)

Every row below was produced by real HTTP requests against
`https://tomato-live-3tnn.onrender.com`, not by unit tests; the full
request/response transcript is kept with the deployment run
(`verification/transcript-2026-12-26T19-28-48-582Z.txt` and the follow-up
run, 23/23 checks).

| Check | Observed |
|-------|----------|
| `GET /health` | `200 {"ok":true}` (~240 ms) |
| `GET /docs/` | `200 text/html`, Swagger UI titled "Tomato Live API docs"; `/openapi.json` lists 16 paths |
| `POST /api/eval/actors` | `201`, riders created online in Redis GEO |
| Accept unpaid order | `402 PAYMENT_REQUIRED` |
| Signed `payment.succeeded` | `200`, order `payment_status=paid` |
| ACCEPTED → READY | `200` → `200` |
| Dispatch offer to nearest online rider | created automatically by the in-process worker |
| `POST /api/riders/:id/location` | `200`, `online:true` |
| Rider accepts offer | `200`, order gets `rider_id` |
| `GET /api/orders/:id/track` (SSE) | streamed `event: track` snapshots every ~1 s |
| PICKED_UP → DELIVERED | `200` → `200` |
| Forged signature / wrong-body signature / 1-hour-old timestamp | `401` each |
| Replayed webhook | `200 {"duplicate":true}`, nothing applied twice |
| Accept an offer after its 30 s TTL | `409 OFFER_EXPIRED` |
| Public sign-up with `role:"admin"` | `403` |
| `POST /api/support/ask` | `200`, `source:"llm-tools"`, `tools_used:["get_order_status"]`, model-phrased answer |

Known gaps in that verification: the **successful** LLM call writes no
server log line (only failures are logged), so the model call was proven
from the response contract and repeated non-deterministic phrasing rather
than from Render's log stream. `support-hardening.patch` adds the missing
log line.

### Honest feature status

Working end to end on the live URL: JWT auth and ownership checks, order
creation with idempotency, the PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED
machine with role enforcement, HMAC-verified payments webhook with replay
protection and amount matching, Redis GEO rider tracking with a
60-second online window, BullMQ dispatch with one-offer-at-a-time,
expiry, capacity limits and a single winner per order, SSE tracking with
ETA, the eval actor factory, and the tool-calling support assistant with
a deterministic fallback.

Limits you should know before calling this production-ready:

1. **Connection ceiling.** The free Supabase Session pooler allows **15
   clients** (`pool_size: 15`) while `src/common/db.js` creates a pool of
   20. 15 concurrent queries succeed; the 16th fails with
   `(EMAXCONNSESSION) max clients reached in session mode`. Sequential
   traffic and the cron jobs are unaffected. `db-pool.patch` lowers the
   pool to 10.
2. **TLS is encrypted but unverified** (`sslmode=no-verify`), for the
   certificate-chain reason above. Pinning Supabase's CA (`ssl.ca`)
   would need a code change.
3. **Free Key Value is in-memory.** A restart wipes `riders:geo`,
   `riders:last_seen` and any queued BullMQ jobs. Orders survive in
   Postgres, riders return online on their next location ping, and the
   worker's 5-second scan re-offers READY orders with no live offer.
4. **Render free web services sleep** after ~15 minutes without traffic
   and have 750 instance-hours per workspace per month; one always-on
   service uses ~744 h/month, so a second free service in the same
   workspace would exhaust the budget.
5. **Supabase free projects pause** after ~7 days without database
   activity. `/health` never touches Postgres, which is why the 6-hour
   `POST /api/eval/actors` cron exists. If that cron stops, the app dies
   even though Render is awake.
6. **Groq free tier is rate-limited** (30 req/min, 1 000 req/day for
   gpt-oss-20b; we saw a `429` during testing). On any LLM error the
   assistant silently degrades to `source:"fallback-tools"` — correct
   behaviour, but it means answer quality varies with quota.
7. **Payments are simulated.** Signature, replay and amount checks are
   real; there is no payment provider, refunds, partial payments,
   settlement or reconciliation, and no real money moves.
8. **Eval hooks are enabled on a public URL.** Anyone can mint rider,
   restaurant and customer tokens, and the 6-hour keepalive cron calls
   the same endpoint. That is deliberate for evaluation and unsafe for
   production.
9. **Not implemented at all:** admin bootstrapping, password reset, token
   refresh/revocation, request rate limiting, menus/pricing/inventory,
   multi-currency pricing, notifications (push/SMS/email), analytics,
   metrics/tracing endpoints, horizontal scaling (single instance, and
   the dispatch worker assumes one process group), and per-rider payouts.
10. **Support assistant scope:** read-only order questions for the caller.
    It cannot cancel, refund, re-dispatch or contact a human.

### AI usage log

**The application code in this repository was written by AI agents.** It
was produced in Arena.ai's Agent Mode, an AI agent working in a sandboxed
workspace against this repository — not typed by a human. The agent read
the code, ran the local pre-flight checks, drove the live verification
and wrote these documents. A human directed the work, created the
provider accounts, typed every secret into provider dashboards, and made
every dashboard decision; no secret was ever committed or printed.

| Date | Actor | What happened |
|------|-------|---------------|
| 2026-12-27 | AI agent | Read the whole repository (server, config, db, redis, auth, orders, payments, riders, dispatch, support, eval, OpenAPI). |
| 2026-12-27 | AI agent | Pre-flight against Supabase: applied `src/db/schema.sql` twice (idempotent), verified `pgcrypto`/`gen_random_uuid`, transactions, and the 15-connection pooler ceiling; found the `sslmode=require` incompatibility and the 15-vs-20 pool mismatch. |
| 2026-12-27 | AI agent | Probed Groq directly: `openai/gpt-oss-120b` fails this repo's tool schemas (`400 tool_use_failed`), `openai/gpt-oss-20b` completes the tool loop; recommended the model change. |
| 2026-12-27 | AI agent | Ran a 23-check live verification suite against the deployment (order flow, forged/replayed webhooks, expired offer, admin sign-up, SSE, support assistant) and wrote the transcript. |
| 2026-12-27 | AI agent | Wrote this README patch, the `.patch` files for the pool size, the missing LLM log line and the architecture gaps. |
| 2026-12-27 | Human | Created Supabase/Render/Groq/cron-job.org accounts, chose the DB password, pasted environment variables into Render, created the two cron jobs, clicked deploy. |

## Quick start

```bash
cp .env.example .env        # fill in values; never commit .env
docker compose up --build   # app on :3000, postgres, redis, worker
```

Or without Docker, with Postgres and Redis running locally:

```bash
npm install
cp .env.example .env        # point DATABASE_URL / REDIS_URL at your services
npm start                   # HTTP server (dispatch worker runs in-process)
npm run worker              # ...or run the dispatch worker separately
```

Health check: `GET /health` → `{"ok":true}`.

## Configuration

All settings are environment variables — see `.env.example`. Highlights:
`DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET`
(tests use `whsec_aiopen_r2_test`), `ENABLE_EVAL_HOOKS`,
`DISPATCH_RADIUS_KM`, `OFFER_TTL_SECONDS`, `OPENAI_API_KEY`.

## Errors

Every error response uses one format:

```json
{"error":{"code":"VALIDATION_ERROR","message":"email is required"}}
```

## Auth and roles

Roles: `customer`, `restaurant`, `rider`, `admin`.

```http
POST /api/auth/register   {email, password, role, name?, capacity?, lat?, lng?}
POST /api/auth/login      {email, password}            -> {id, token, role, ...}
GET  /api/auth/me         Authorization: Bearer <token>
```

Passwords are bcrypt-hashed; tokens are JWTs valid 7 days. Send the token
as `Authorization: Bearer <token>`. Every endpoint also checks ownership:
customers see only their orders, restaurants only their own, riders only
offers/assignments addressed to them, admins everything.

## Eval actor factory (tests only)

Enabled only when `ENABLE_EVAL_HOOKS=true` (otherwise 404). Never in production.

```http
POST /api/eval/actors
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}
→ 201 {"riders":[{"id","token","capacity"}],
       "restaurants":[{"id","token"}],
       "customers":[{"id","token"}]}
```

Riders are created online at `near` (small spread) so dispatch works
immediately; `rider_capacity` defaults to 2.

## Orders

```http
POST /api/orders            Authorization: Bearer <customer token>
Headers: Idempotency-Key: <unique per intended order>   (recommended)
{"restaurant_id":"...","items":[{"name":"Dosa","price":120,"qty":2}],
 "delivery_lat":12.97,"delivery_lng":77.59}
→ 201 {"id":"...","status":"PLACED","total":240,...}
```

`total` is computed from `items` (`price × qty`) or taken from an explicit
`total` field. Parallel retries with the same `Idempotency-Key` create
exactly one order and all return it.

```http
GET /api/orders/:id         owner customer/restaurant, assigned rider, or admin
GET /api/orders?status=READY   list visible to the caller
POST /api/orders/:id/status {"status":"ACCEPTED"}
```

Status machine: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`.
Only single next steps are legal; anything else is
`409 INVALID_STATUS_TRANSITION`. Who moves what: the owning restaurant
`ACCEPTED` (only after payment) and `READY`; the assigned rider
`PICKED_UP` and `DELIVERED`. While READY and assigned, an order keeps
status `READY` with `rider_id` set.

Cancellation rules:

| From     | Customer (owner) | Restaurant (owner) | Rider | Admin |
|----------|------------------|--------------------|-------|-------|
| PLACED   | ✔ | ✔ | ✘ | ✔ |
| ACCEPTED | ✔ | ✔ | ✘ | ✔ |
| READY    | ✘ | ✘ | ✘ | ✔ |
| PICKED_UP| ✘ | ✘ | ✘ | ✘ |
| DELIVERED/CANCELLED | ✘ | ✘ | ✘ | ✘ |

## Payments webhook

```http
POST /api/payments/webhook
X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"...","amount":500}}
→ 200 {"received":true,"duplicate":false,"payment_status":"paid",...}
```

The signature is checked in constant time over the **raw** body, timestamps
outside ±300s are rejected, the amount must equal the order total (`422`
otherwise), and each event `id` is processed exactly once (replays return
`200 {"duplicate":true,...}` and change nothing). The secret comes from
`PAYMENT_WEBHOOK_SECRET` (tests use `whsec_aiopen_r2_test`). A restaurant
can only `ACCEPT` an order after payment (`402 PAYMENT_REQUIRED` before).

## Rider location

```http
POST /api/riders/:id/location   (the rider themself, or an admin)
{"lat":12.9716,"lng":77.5946}   → 200 {"rider_id":"...","lat":...,"lng":...,"online":true, ...}
GET  /api/riders/:id/location   (self or admin) → same fields + online flag
```

Positions live in Redis GEO (`riders:geo`) with a `riders:last_seen`
sorted set. A rider who has been silent for 60s is offline and receives
no dispatch offers; the window is `RIDER_ONLINE_WINDOW_SECONDS`.

## Dispatch offers (BullMQ worker)

When an order becomes `READY`, the HTTP request only enqueues a BullMQ
job — a **worker** (`npm run worker`, or in-process under `npm start`)
does the matching: nearest online rider within `DISPATCH_RADIUS_KM`
(default 20) of the restaurant who has spare capacity gets one offer
at a time. Offers expire after `OFFER_TTL_SECONDS` (default 30), then
the next rider is tried; a periodic scan retries unassigned orders.

```http
GET  /api/riders/:id/offers
→ {"offers":[{"offer_id":"...","order_id":"...",...}]}
POST /api/riders/:id/offers/:offerId/accept | /decline
```

Accepting runs in one transaction with conditional updates: at most one
rider ever wins an order, and a rider is never pushed over capacity
(409 `ORDER_ALREADY_ASSIGNED` / `CAPACITY_EXCEEDED` / `OFFER_EXPIRED` /
`OFFER_NOT_PENDING` for losers and latecomers).

## Live tracking (SSE)

```http
GET /api/orders/:id/track        Authorization: Bearer <token>  (or ?token=)
Accept: text/event-stream
→ event: track
  data: {"id":"...","status":"PICKED_UP","rider_id":"...",
         "rider_location":{"lat":12.97,"lng":77.59},
         "eta_seconds":420,"eta_minutes":7,...}
```

A snapshot is emitted immediately and then about every second, recomputed
from the order, the rider's Redis GEO position and real distances
(25 km/h; rider→restaurant→drop-off as coordinates allow, with a
documented per-status estimate otherwise). Same ownership rules as
`GET /api/orders/:id`.

## Support assistant

```http
POST /api/support/ask      Authorization: Bearer <token>
{"question":"where is my order?"}              (order_id optional)
→ {"answer":"Current status: READY. ...","order_id":"...","status":"READY",
   "delay":{"is_delayed":false,"reason":"ON_TIME",...},"tools_used":[...]}
```

An OpenAI-compatible LLM (`OPENAI_API_KEY`, `OPENAI_BASE_URL`,
`OPENAI_MODEL`) answers through three read-only tools —
`get_order_status`, `get_rider_location`, `get_order_timeline` — that
execute against the caller's real orders only, so it can never invent a
status. With no key (or on LLM failure) the same tools produce a
deterministic grounded answer instead of an error. Delay reasons for
ops: `AWAITING_PAYMENT`, `RESTAURANT_NOT_ACCEPTED`, `PREPARATION_DELAY`,
`AWAITING_RIDER`, `RIDER_TOOK_LONG_TO_PICK_UP`, `IN_TRANSIT_TOO_LONG`,
`DELIVERED_LATE`, `ON_TIME` — see `GET /api/admin/delays` (admin only).

## API docs

Interactive OpenAPI docs (Swagger UI) at **`/docs`**; the raw spec is at
`/openapi.json` (also `/docs/openapi.json`).
