'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./_helper');
const { query } = require('../src/common/db');

let customer; let otherCustomer; let restaurant; let otherRestaurant; let rider; let otherRider; let admin;
let seq = 0;

test.before(async () => {
  await h.startServer();
  await h.resetDb();
  customer = await h.registerUser('customer');
  otherCustomer = await h.registerUser('customer');
  restaurant = await h.registerUser('restaurant', { lat: 12.9716, lng: 77.5946 });
  otherRestaurant = await h.registerUser('restaurant');
  rider = await h.registerUser('rider');
  otherRider = await h.registerUser('rider');
  admin = await h.registerUser('admin');
});
test.after(async () => { await h.stopAll(); });

async function createOrder() {
  seq += 1;
  const res = await h.api('POST', '/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': `status-${seq}-${Date.now()}` },
    body: { restaurant_id: restaurant.id, total: 250 },
  });
  assert.equal(res.status, 201);
  return res.body;
}

async function markPaid(orderId) {
  // Simulates a successful payment at the DB level; the webhook itself
  // is covered end-to-end in payments.test.js.
  await query(`UPDATE orders SET payment_status='paid', paid_at=now() WHERE id=$1`, [orderId]);
}

function setStatus(orderId, status, token) {
  return h.api('POST', `/api/orders/${orderId}/status`, { token, body: { status } });
}

async function advanceToReady(order) {
  await markPaid(order.id);
  let r = await setStatus(order.id, 'ACCEPTED', restaurant.token);
  assert.equal(r.status, 200, r.text);
  r = await setStatus(order.id, 'READY', restaurant.token);
  assert.equal(r.status, 200, r.text);
  return r.body;
}

test('happy path PLACED>ACCEPTED>READY>PICKED_UP>DELIVERED with right actors', async () => {
  const order = await createOrder();
  await markPaid(order.id);

  let r = await setStatus(order.id, 'ACCEPTED', restaurant.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'ACCEPTED');
  assert.ok(r.body.accepted_at);

  r = await setStatus(order.id, 'READY', restaurant.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'READY');
  assert.ok(r.body.ready_at);

  // Dispatch assigns the rider in the dispatch feature; here we set the
  // assignment directly to test the pickup/deliver role rules.
  await query('UPDATE orders SET rider_id=$1 WHERE id=$2', [rider.id, order.id]);

  r = await setStatus(order.id, 'PICKED_UP', rider.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'PICKED_UP');

  r = await setStatus(order.id, 'DELIVERED', rider.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'DELIVERED');
  assert.ok(r.body.delivered_at);
});

test('illegal moves are rejected: skips, backwards, same-state, after DELIVERED', async () => {
  const order = await createOrder();
  await markPaid(order.id);

  for (const target of ['READY', 'PICKED_UP', 'DELIVERED', 'PLACED']) {
    const r = await setStatus(order.id, target, restaurant.token);
    assert.equal(r.status, 409, `${target}: ${r.text}`);
    assert.equal(r.body.error.code, 'INVALID_STATUS_TRANSITION');
  }

  await setStatus(order.id, 'ACCEPTED', restaurant.token);
  const backwards = await setStatus(order.id, 'PLACED', restaurant.token);
  assert.equal(backwards.status, 409);

  // Drive to DELIVERED then everything must fail.
  await setStatus(order.id, 'READY', restaurant.token);
  await query('UPDATE orders SET rider_id=$1 WHERE id=$2', [rider.id, order.id]);
  await setStatus(order.id, 'PICKED_UP', rider.token);
  await setStatus(order.id, 'DELIVERED', rider.token);
  for (const target of ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) {
    const r = await setStatus(order.id, target, admin.token);
    assert.equal(r.status, 409, `DELIVERED->${target}: ${r.text}`);
  }
});

test('role and ownership checks on transitions', async () => {
  const order = await advanceToReady(await createOrder());
  await query('UPDATE orders SET rider_id=$1 WHERE id=$2', [rider.id, order.id]);

  const fresh = await createOrder();
  await markPaid(fresh.id);
  assert.equal((await setStatus(fresh.id, 'ACCEPTED', customer.token)).status, 403);
  assert.equal((await setStatus(fresh.id, 'ACCEPTED', otherRestaurant.token)).status, 403);
  assert.equal((await setStatus(fresh.id, 'ACCEPTED', rider.token)).status, 403);
  assert.equal((await setStatus(fresh.id, 'ACCEPTED', admin.token)).status, 403);

  assert.equal((await setStatus(order.id, 'PICKED_UP', restaurant.token)).status, 403);
  assert.equal((await setStatus(order.id, 'PICKED_UP', otherRider.token)).status, 403);
  assert.equal((await setStatus(order.id, 'PICKED_UP', customer.token)).status, 403);

  const noAuth = await h.api('POST', `/api/orders/${order.id}/status`, { body: { status: 'PICKED_UP' } });
  assert.equal(noAuth.status, 401);
});

test('cancellation rules per role and state', async () => {
  // customer cancels PLACED
  let o = await createOrder();
  let r = await setStatus(o.id, 'CANCELLED', customer.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'CANCELLED');
  assert.ok(r.body.cancelled_at);
  // double cancel rejected
  assert.equal((await setStatus(o.id, 'CANCELLED', customer.token)).status, 409);

  // customer cancels ACCEPTED; restaurant cancels ACCEPTED
  o = await createOrder();
  await markPaid(o.id);
  await setStatus(o.id, 'ACCEPTED', restaurant.token);
  assert.equal((await setStatus(o.id, 'CANCELLED', customer.token)).status, 200);

  o = await createOrder();
  await markPaid(o.id);
  await setStatus(o.id, 'ACCEPTED', restaurant.token);
  assert.equal((await setStatus(o.id, 'CANCELLED', restaurant.token)).status, 200);

  // customer/restaurant cannot cancel READY, admin can
  o = await advanceToReady(await createOrder());
  assert.equal((await setStatus(o.id, 'CANCELLED', customer.token)).status, 409);
  assert.equal((await setStatus(o.id, 'CANCELLED', restaurant.token)).status, 409);
  assert.equal((await setStatus(o.id, 'CANCELLED', rider.token)).status, 403);
  assert.equal((await setStatus(o.id, 'CANCELLED', otherCustomer.token)).status, 403);
  assert.equal((await setStatus(o.id, 'CANCELLED', admin.token)).status, 200);

  // nobody cancels PICKED_UP
  o = await advanceToReady(await createOrder());
  await query('UPDATE orders SET rider_id=$1 WHERE id=$2', [rider.id, o.id]);
  await setStatus(o.id, 'PICKED_UP', rider.token);
  assert.equal((await setStatus(o.id, 'CANCELLED', admin.token)).status, 409);
  assert.equal((await setStatus(o.id, 'CANCELLED', customer.token)).status, 409);
});

test('unknown or missing target status is a 400; missing order is 404; lowercase works', async () => {
  const o = await createOrder();
  await markPaid(o.id);

  const bad = await setStatus(o.id, 'FLYING', restaurant.token);
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');

  const missing = await h.api('POST', `/api/orders/${o.id}/status`, { token: restaurant.token, body: {} });
  assert.equal(missing.status, 400);

  const notFoundOrder = await setStatus('00000000-0000-0000-0000-000000000099', 'ACCEPTED', restaurant.token);
  assert.equal(notFoundOrder.status, 404);

  const lower = await setStatus(o.id, 'accepted', restaurant.token);
  assert.equal(lower.status, 200);
  assert.equal(lower.body.status, 'ACCEPTED');
});
