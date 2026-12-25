# Tomato Live — Architecture

A food-dispatch backend: customers place orders, restaurants accept and
prepare them, riders deliver them. One Node/Express app, PostgreSQL for
truth, Redis (GEO + sorted sets) for live rider positions, BullMQ for
background dispatch work, JWT for auth. Plain JavaScript, no build step.

## Layout

```
docker-compose.yml          app + worker + postgres + redis
Dockerfile
.env.example                every setting, no real secrets
src/
  server.js                 HTTP entry point (migrations, listen, shutdown)
  worker.js                 BullMQ dispatch worker entry point (separate process)
  app.js                    Express app factory (no listen, easy to test)
  common/
    config.js               all env vars in one place (with common aliases)
    db.js                   pg Pool, idempotent migrations, withTransaction()
    redis.js                shared Redis client + BullMQ client factory, keys
    auth.js                 JWT sign/verify, bcrypt hashing, role guards
    errors.js               ApiError + the ONE error format (see below)
    validate.js             small input validators (400 on bad input)
  db/schema.sql             all tables; applied on boot, safe to re-run
  modules/<feature>/
    routes.js               HTTP endpoints for that feature
    service.js              business logic (routes stay thin)
    (dispatch also has queue.js + worker.js)
tests/                      integration tests against real Postgres + Redis
scripts/                    helper scripts (load test)
```

## The one error format

Every failure, from any route or middleware, is:

```json
{"error":{"code":"VALIDATION_ERROR","message":"email is required"}}
```

`common/errors.js` owns this. Handlers throw `ApiError`s and a single
error middleware formats them. 404s and JSON parse errors use it too.

## Actors and ownership

`users.role` is one of `customer | restaurant | rider | admin`. JWTs carry
`{sub, role}`. Guards: `authRequired` then `requireRole(...)`. Beyond role,
every service checks ownership: a customer only ever sees their own orders,
a restaurant only its own, a rider only orders offered to / assigned to
them (admins see all). Support answers use the same checks, see below.

## Orders and status machine

```
PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
```

Cancellation rules (also documented in README/OpenAPI):

| From        | Customer | Restaurant (owner) | Rider (assigned) | Admin |
|-------------|----------|--------------------|------------------|-------|
| PLACED      | cancel   | cancel             | no               | cancel |
| ACCEPTED    | cancel   | cancel             | no               | cancel |
| READY       | no       | no                 | no               | cancel |
| PICKED_UP   | no       | no                 | no               | no    |
| DELIVERED   | no       | no                 | no               | no    |
| CANCELLED   | no       | no                 | no               | no    |

Forward moves are single steps only, by role: restaurant accepts (only
after payment — see Payments) and marks READY; the assigned rider picks
up and delivers. Anything else is `409 INVALID_STATUS_TRANSITION`.
While an order is READY and assigned, it stays `READY` with
`rider_id` set — assignment is a field, not an extra status. Cancelling
frees the rider and cancels any pending dispatch offer.

Order creation takes an `Idempotency-Key` header. A unique index on
`(customer_id, idempotency_key)` plus insert-or-fetch inside the request
means parallel retries with the same key create exactly one order and
all return it.

`total` is computed from `items` (`price * qty`) when items are sent, or
taken from an explicit `total`/`amount` field. Money is stored as a
numeric with two decimals and compared exactly for payments.

## Payments webhook

`POST /api/payments/webhook` is verified before anything else:

1. Read the raw body bytes (kept by the JSON parser's `verify` hook).
2. Parse `X-Signature: t=<unix>,v1=<hex>`, recompute
   `HMAC-SHA256(secret, "<t>.<raw body>")` and compare in constant time
   (`crypto.timingSafeEqual`, length-checked first).
3. Reject timestamps older/newer than the tolerance (default 300s) so a
   captured request cannot be replayed later.
4. Only then look at the JSON. `payment.succeeded` events are recorded in
   `payment_events` by event `id` — a second delivery of the same id is
   acknowledged (`200`, `duplicate:true`) and does nothing.
5. The webhook `amount` must equal the order `total`, otherwise the
   payment is refused and the order stays unpaid.

Effect of a good `payment.succeeded`: order `payment_status = paid`.
A restaurant may only move `PLACED -> ACCEPTED` on a paid order.

## Rider location and "online"

`POST /api/riders/:id/location {lat,lng}` writes the rider into Redis GEO
(`riders:geo`) and stamps `riders:last_seen` (a sorted set scored by
unix time) plus the `users.last_seen_at` mirror. A rider is online iff
their last-seen stamp is within 60s (configurable). Offline is computed
when read — no sweeper job needed — so dispatch never offers work to a
rider who has gone silent.

## Dispatch (BullMQ worker, never in a request)

State changes only enqueue jobs; a BullMQ **worker** does the matching:

- `dispatch/order` — when an order becomes READY (and on retries).
  Looks up riders in Redis GEOSEARCH by radius (default 20 km) from the
  restaurant, nearest first; skips riders who are offline, at capacity
  (active assignments + pending offers), or who already let this order's
  offer expire while another rider is available. Creates at most one
  `pending` offer per order (partial unique index), then enqueues
  `dispatch/expire-offer` delayed by the offer TTL (30s).
- `dispatch/expire-offer/<offerId>` — if the offer is still pending and
  past expiry, mark it `expired` with a conditional update and enqueue a
  fresh `dispatch/order` for the next rider.
- `dispatch/retry-scan` (repeatable, every few seconds) — re-enqueues
  READY orders that have no rider and no live offer, so orders that
  could not be matched (everyone full/offline) are retried automatically.

Accepting (`POST /api/riders/:id/offers/:offerId/accept`) is the safety
core. It runs in **one transaction**:

1. `SELECT ... FOR UPDATE` the offer; must be `pending` and unexpired.
2. `SELECT ... FOR UPDATE` the rider row (serialises this rider's accepts).
3. Count the rider's active orders (`READY` assigned + `PICKED_UP`); must
   be `< capacity`.
4. Conditional update: `UPDATE orders SET rider_id = $rider
   WHERE id = $order AND status = 'READY' AND rider_id IS NULL` — exactly
   one row must change, so two riders can never win the same order.
5. Conditional update the offer to `accepted`.

Any failure rolls the whole thing back with a `409`. The HTTP server also
runs the worker in-process by default (so a single `npm start` does
everything); `npm run worker` / the compose `worker` service runs it standalone,
and BullMQ makes sure a job is only processed once either way.

## Tracking (SSE)

`GET /api/orders/:id/track` streams Server-Sent Events. It polls the
order + rider GEO position every second and emits an event whenever
something changes (and a heartbeat otherwise):

```json
{"id":"...","order_id":"...","status":"READY","rider_id":"...",
 "rider_location":{"lat":12.9,"lng":77.6},"eta_seconds":420,...}
```

ETA = time for the rider to reach the restaurant (if not picked up yet)
plus restaurant→drop-off, at 25 km/h, using real coordinates when the
order/rider have them and a documented per-status estimate otherwise.

## Support assistant (tool-calling LLM)

`POST /api/support/ask {question, order_id?}`. The order is the caller's
own most recent active order unless `order_id` is given (ownership is
checked before any tool runs). An OpenAI-compatible chat model is given
three read-only tools — `get_order_status`, `get_rider_location`,
`get_order_timeline` — which execute against the real database and only
return orders the caller may see. The model must answer from tool
results only; the system prompt forbids inventing a status, and if no
tool result exists the answer says so. If no LLM key is configured (or
the LLM call fails) the same internal tools produce a deterministic,
fully grounded answer instead of an error.

Delay classification (shared by the support answer and `GET
/api/admin/delays`) labels stuck orders for ops:
`AWAITING_PAYMENT`, `RESTAURANT_NOT_ACCEPTED` (PLACED too long),
`PREPARATION_DELAY` (ACCEPTED too long), `AWAITING_RIDER` (READY, nobody
assigned), `RIDER_TOOK_LONG_TO_PICK_UP`, `DELIVERED_LATE`, or `ON_TIME`.

## Eval hook

`POST /api/eval/actors` exists only when `ENABLE_EVAL_HOOKS=true`
(otherwise the route does not answer — 404). It bulk-creates riders,
restaurants and customers around a `near` point with signed tokens, so
load/eval harnesses can set up a city in one call. Riders start online
in Redis GEO at that point (tiny per-rider offset) so dispatch works
immediately. Never enable it in production.
