-- Tomato Live schema. Applied on boot (src/common/db.js). Idempotent:
-- every statement can run many times against the same database safely.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- One table for every kind of actor. `role` says which kind.
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role          TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  email         TEXT UNIQUE,
  phone         TEXT,
  password_hash TEXT,
  name          TEXT,
  -- riders: how many orders they may carry at once. Others: unused.
  capacity      INTEGER NOT NULL DEFAULT 2,
  -- restaurant kitchen location / rider last known location (mirrors Redis GEO)
  lat           NUMERIC,
  lng           NUMERIC,
  last_seen_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS users_role_idx ON users (role);
CREATE INDEX IF NOT EXISTS users_phone_idx ON users (phone);

-- Orders. Status machine: PLACED > ACCEPTED > READY > PICKED_UP > DELIVERED
-- (+ CANCELLED). `rider_id` is set by dispatch while status stays READY.
CREATE TABLE IF NOT EXISTS orders (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      UUID NOT NULL REFERENCES users(id),
  restaurant_id    UUID NOT NULL REFERENCES users(id),
  rider_id         UUID REFERENCES users(id),
  status           TEXT NOT NULL DEFAULT 'PLACED'
                     CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  total            NUMERIC(12,2) NOT NULL DEFAULT 0,
  currency         TEXT NOT NULL DEFAULT 'INR',
  items            JSONB NOT NULL DEFAULT '[]'::jsonb,
  delivery_lat     NUMERIC,
  delivery_lng     NUMERIC,
  delivery_address TEXT,
  idempotency_key  TEXT,
  payment_status   TEXT NOT NULL DEFAULT 'unpaid'
                     CHECK (payment_status IN ('unpaid','paid','refunded')),
  paid_at          TIMESTAMPTZ,
  payment_event_id TEXT,
  accepted_at      TIMESTAMPTZ,
  ready_at         TIMESTAMPTZ,
  picked_up_at     TIMESTAMPTZ,
  delivered_at     TIMESTAMPTZ,
  cancelled_at     TIMESTAMPTZ,
  cancelled_by     TEXT,
  cancellation_reason TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_idx ON orders (rider_id);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders (status);
-- One order per (customer, Idempotency-Key): the backbone of safe retries.
CREATE UNIQUE INDEX IF NOT EXISTS orders_customer_idempotency_uidx
  ON orders (customer_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- One row per webhook event id, ever. This is what makes each payment
-- event handled exactly once, however many times it is delivered.
CREATE TABLE IF NOT EXISTS payment_events (
  id          TEXT PRIMARY KEY,
  order_id    UUID REFERENCES orders(id),
  type        TEXT NOT NULL,
  amount      NUMERIC(12,2),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS payment_events_order_idx ON payment_events (order_id);

-- Dispatch offers. At most ONE pending offer per order at any moment
-- (partial unique index below); the worker walks riders nearest-first,
-- each offer living OFFER_TTL_SECONDS before the next rider is tried.
CREATE TABLE IF NOT EXISTS rider_offers (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','accepted','expired','declined','cancelled')),
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS rider_offers_one_pending_per_order
  ON rider_offers (order_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS rider_offers_rider_idx ON rider_offers (rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS rider_offers_order_idx ON rider_offers (order_id, created_at);
