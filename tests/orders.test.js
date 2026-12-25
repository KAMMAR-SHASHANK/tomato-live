'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./_helper');
const { query } = require('../src/common/db');

let customer; let restaurant; let otherCustomer; let rider; let admin;

test.before(async () => {
  await h.startServer();
  await h.resetDb();
  customer = await h.registerUser('customer');
  otherCustomer = await h.registerUser('customer');
  restaurant = await h.registerUser('restaurant', { lat: 12.9716, lng: 77.5946 });
  rider = await h.registerUser('rider');
  admin = await h.registerUser('admin');
});
test.after(async () => { await h.stopAll(); });

async function createOrder(extra = {}, key) {
  return h.api('POST', '/api/orders', {
    token: customer.token,
    headers: key ? { 'Idempotency-Key': key } : undefined,
    body: { restaurant_id: restaurant.id, ...extra },
  });
}

test('create computes total from items and returns id/status/total', async () => {
  const res = await createOrder({
    items: [{ name: 'Dosa', price: 120, qty: 2 }, { name: 'Coffee', price: 60, qty: 1 }],
    delivery_lat: 12.98, delivery_lng: 77.6,
  }, 'key-items-1');
  assert.equal(res.status, 201);
  assert.ok(res.body.id);
  assert.equal(res.body.status, 'PLACED');
  assert.equal(res.body.total, 300);
  assert.equal(res.body.customer_id, customer.id);
  assert.equal(res.body.restaurant_id, restaurant.id);
});

test('explicit total is honoured; GET returns the same order for owner and admin', async () => {
  const created = await createOrder({ total: 999 }, 'key-total-1');
  assert.equal(created.status, 201);
  assert.equal(created.body.total, 999);

  const asCustomer = await h.api('GET', `/api/orders/${created.body.id}`, { token: customer.token });
  assert.equal(asCustomer.status, 200);
  assert.equal(asCustomer.body.id, created.body.id);

  const asRestaurant = await h.api('GET', `/api/orders/${created.body.id}`, { token: restaurant.token });
  assert.equal(asRestaurant.status, 200);

  const asAdmin = await h.api('GET', `/api/orders/${created.body.id}`, { token: admin.token });
  assert.equal(asAdmin.status, 200);
});

test('parallel retries with one Idempotency-Key create exactly one order', async () => {
  const key = `parallel-${Date.now()}`;
  const results = await Promise.all(
    Array.from({ length: 10 }, () => createOrder({ total: 500 }, key))
  );
  for (const r of results) assert.equal(r.status, 201);
  const ids = new Set(results.map((r) => r.body.id));
  assert.equal(ids.size, 1, `expected 1 unique order id, got ${[...ids].join(',')}`);

  const count = await query('SELECT count(*)::int AS c FROM orders WHERE idempotency_key = $1', [key]);
  assert.equal(count.rows[0].c, 1);

  // Sequential retry returns the same order too; a new key makes a new order.
  const again = await createOrder({ total: 500 }, key);
  assert.equal(again.body.id, [...ids][0]);
  const fresh = await createOrder({ total: 500 }, `${key}-new`);
  assert.notEqual(fresh.body.id, [...ids][0]);
});

test('ownership: other customer and unassigned rider cannot read the order', async () => {
  const created = await createOrder({ total: 100 }, 'key-own-1');
  const asOther = await h.api('GET', `/api/orders/${created.body.id}`, { token: otherCustomer.token });
  assert.equal(asOther.status, 403);
  assert.equal(asOther.body.error.code, 'FORBIDDEN');

  const asRider = await h.api('GET', `/api/orders/${created.body.id}`, { token: rider.token });
  assert.equal(asRider.status, 403);

  const missing = await h.api('GET', '/api/orders/00000000-0000-0000-0000-000000000000', { token: admin.token });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'NOT_FOUND');
});

test('only customers create orders; validation errors are standard', async () => {
  const asRestaurant = await h.api('POST', '/api/orders', {
    token: restaurant.token,
    body: { restaurant_id: restaurant.id, total: 10 },
  });
  assert.equal(asRestaurant.status, 403);

  const noAuth = await h.api('POST', '/api/orders', { body: { restaurant_id: restaurant.id, total: 10 } });
  assert.equal(noAuth.status, 401);

  const noRestaurant = await createOrder({ total: 10 }, null);
  assert.equal(noRestaurant.status, 201); // restaurant_id is added by helper below? see next
});

test('missing/invalid restaurant and bad item price are rejected', async () => {
  const missing = await h.api('POST', '/api/orders', { token: customer.token, body: { total: 10 } });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, 'VALIDATION_ERROR');

  const unknown = await h.api('POST', '/api/orders', {
    token: customer.token,
    body: { restaurant_id: '00000000-0000-0000-0000-000000000001', total: 10 },
  });
  assert.equal(unknown.status, 404);

  const badPrice = await createOrder({ items: [{ name: 'NoPrice', qty: 1 }] });
  assert.equal(badPrice.status, 400);
});
