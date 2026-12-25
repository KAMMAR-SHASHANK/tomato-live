'use strict';

// Load test: 100 riders, 300 orders, must finish inside 2 minutes with
// ZERO double assignments (checked client-side on every accept and
// again in SQL at the end). Skipped unless RUN_LOAD=1:
//
//   npm run test:load
//
// Uses the production offer TTL (30s), not the 3s test TTL.

if (!process.env.OFFER_TTL_SECONDS) process.env.OFFER_TTL_SECONDS = '30';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./_helper');
const { query } = require('../src/common/db');

const RUN = process.env.RUN_LOAD === '1';
const SECRET = 'whsec_aiopen_r2_test';
const NEAR = { lat: 12.9716, lng: 77.5946 };
const RIDER_COUNT = 100;
const ORDER_COUNT = 300;
const TIME_BUDGET_MS = 120000;

test.before(async () => {
  if (!RUN) return;
  await h.startServer();
  await h.startWorker();
  await h.resetDb();
});
test.after(async () => {
  // Always release the Redis/PG clients created at import time, even
  // when this file is skipped — otherwise the process never exits.
  await h.stopAll();
});

async function runPool(items, worker, concurrency = 20) {
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await worker(item);
    }
  });
  await Promise.all(runners);
}

test('load: 100 riders / 300 orders in under 2 minutes, zero double assignment', { skip: !RUN }, async (t) => {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;

  // --- setup: one city via the eval hook ---------------------------------
  const actors = await h.api('POST', '/api/eval/actors', {
    body: {
      riders: RIDER_COUNT, restaurants: 1, customers: 10,
      near: NEAR, rider_capacity: 2,
    },
  });
  assert.equal(actors.status, 201, actors.text);
  const { riders, restaurants, customers } = actors.body;
  assert.equal(riders.length, RIDER_COUNT);
  const restaurant = restaurants[0];
  t.diagnostic(`actors created in ${elapsed()}ms`);

  // --- create 300 orders (concurrent batches, idempotency keys) ----------
  const orders = new Array(ORDER_COUNT);
  await runPool(Array.from({ length: ORDER_COUNT }, (_, i) => i), async (i) => {
    const customer = customers[i % customers.length];
    const res = await h.api('POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': `load-${i}` },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Load Meal', price: 100 + i, qty: 1 }],
        delivery_lat: NEAR.lat + 0.02, delivery_lng: NEAR.lng + 0.02,
      },
    });
    assert.equal(res.status, 201, res.text);
    orders[i] = res.body;
  });
  t.diagnostic(`${ORDER_COUNT} orders created in ${elapsed()}ms`);
  assert.equal(new Set(orders.map((o) => o.id)).size, ORDER_COUNT);

  // --- pay all (signed webhooks), accept all, mark all READY -------------
  await runPool(orders, async (order) => {
    const raw = JSON.stringify({
      id: `evt_load_${order.id}`, type: 'payment.succeeded',
      data: { order_id: order.id, amount: Number(order.total) },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = `t=${ts},v1=${crypto.createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex')}`;
    const paid = await h.api('POST', '/api/payments/webhook', { body: raw, headers: { 'X-Signature': sig } });
    assert.equal(paid.status, 200, paid.text);
  });
  await runPool(orders, async (order) => {
    const accepted = await h.api('POST', `/api/orders/${order.id}/status`, {
      token: restaurant.token, body: { status: 'ACCEPTED' },
    });
    assert.equal(accepted.status, 200, accepted.text);
    const ready = await h.api('POST', `/api/orders/${order.id}/status`, {
      token: restaurant.token, body: { status: 'READY' },
    });
    assert.equal(ready.status, 200, ready.text);
  });
  t.diagnostic(`all orders READY in ${elapsed()}ms`);

  // --- rider fleet: poll offers, accept, deliver, repeat ------------------
  const assignmentByOrder = new Map();
  const doubleAssignments = [];
  let deliveredCount = 0;
  let acceptConflicts = 0;

  async function riderLoop(rider) {
    const deadline = Date.now() + TIME_BUDGET_MS;
    while (Date.now() < deadline && assignmentByOrder.size < ORDER_COUNT) {
      let offers = [];
      try {
        const res = await h.api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
        if (res.status === 200) offers = res.body.offers || [];
      } catch (_) { /* transient: retry */ }

      if (!offers.length) {
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      const offer = offers[0];
      const accepted = await h.api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
        token: rider.token, body: {},
      }).catch(() => null);
      if (!accepted) { await new Promise((r) => setTimeout(r, 200)); continue; }
      if (accepted.status === 409) { acceptConflicts += 1; await new Promise((r) => setTimeout(r, 150)); continue; }
      if (accepted.status !== 200) { await new Promise((r) => setTimeout(r, 200)); continue; }

      const previous = assignmentByOrder.get(offer.order_id);
      if (previous && previous !== rider.id) {
        doubleAssignments.push({ order_id: offer.order_id, first: previous, second: rider.id });
      } else {
        assignmentByOrder.set(offer.order_id, rider.id);
      }

      const picked = await h.api('POST', `/api/orders/${offer.order_id}/status`, {
        token: rider.token, body: { status: 'PICKED_UP' },
      }).catch(() => null);
      if (picked && picked.status === 200) {
        const delivered = await h.api('POST', `/api/orders/${offer.order_id}/status`, {
          token: rider.token, body: { status: 'DELIVERED' },
        }).catch(() => null);
        if (delivered && delivered.status === 200) deliveredCount += 1;
      }
    }
  }

  await Promise.all(riders.map((rider) => riderLoop(rider)));
  t.diagnostic(
    `fleet done: assigned=${assignmentByOrder.size} delivered=${deliveredCount} ` +
    `acceptConflicts(409)=${acceptConflicts} doubles=${doubleAssignments.length} elapsed=${elapsed()}ms`
  );

  // Ring-fence any in-flight deliveries, then verify in SQL.
  for (let i = 0; i < 40 && deliveredCount < ORDER_COUNT; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    const row = await query(`SELECT count(*)::int AS c FROM orders WHERE status='DELIVERED'`);
    deliveredCount = row.rows[0].c;
  }

  const totalMs = elapsed();
  const doublesSql = await query(
    `SELECT order_id, count(*)::int AS c FROM rider_offers
     WHERE status='accepted' GROUP BY order_id HAVING count(*) > 1`
  );
  const deliveredSql = await query(`SELECT count(*)::int AS c FROM orders WHERE status='DELIVERED'`);
  const unassignedSql = await query(
    `SELECT count(*)::int AS c FROM orders WHERE status='READY' AND rider_id IS NULL`
  );

  t.diagnostic(`FINAL elapsed=${totalMs}ms deliveredSql=${deliveredSql.rows[0].c} doublesSql=${doublesSql.rows.length}`);

  assert.equal(doubleAssignments.length, 0, `client saw double assignment: ${JSON.stringify(doubleAssignments)}`);
  assert.equal(doublesSql.rows.length, 0, 'SQL shows an order with >1 accepted offer');
  assert.equal(assignmentByOrder.size, ORDER_COUNT, 'every order assigned exactly once');
  assert.equal(deliveredSql.rows[0].c, ORDER_COUNT, 'every order delivered');
  assert.equal(unassignedSql.rows[0].c, 0);
  assert.ok(totalMs < TIME_BUDGET_MS, `load took ${totalMs}ms, budget ${TIME_BUDGET_MS}ms`);
});
