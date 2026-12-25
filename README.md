# Tomato Live

Food-dispatch backend: customers order, restaurants accept and prepare,
riders pick up and deliver. Node.js + Express + PostgreSQL + Redis (GEO)
+ BullMQ + JWT, plain JavaScript. See [ARCHITECTURE.md](ARCHITECTURE.md)
for the design in full.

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
