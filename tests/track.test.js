'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./_helper');
const { query } = require('../src/common/db');

const NEAR = { lat: 12.9716, lng: 77.5946 };
let customer; let otherCustomer; let restaurant; let rider;
let seq = 0;

test.before(async () => {
  await h.startServer();
  await h.resetDb();
  customer = await h.registerUser('customer');
  otherCustomer = await h.registerUser('customer');
  restaurant = await h.registerUser('restaurant', { lat: NEAR.lat, lng: NEAR.lng });
  rider = await h.registerUser('rider', { lat: NEAR.lat, lng: NEAR.lng });
});
test.after(async () => { await h.stopAll(); });

async function createOrderAt(statusWanted) {
  seq += 1;
  const created = await h.api('POST', '/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': `track-${seq}-${Date.now()}` },
    body: {
      restaurant_id: restaurant.id, total: 300,
      delivery_lat: NEAR.lat + 0.03, delivery_lng: NEAR.lng + 0.03,
    },
  });
  assert.equal(created.status, 201, created.text);
  const order = created.body;
  if (statusWanted === 'PLACED') return order;
  await query(`UPDATE orders SET payment_status='paid', paid_at=now() WHERE id=$1`, [order.id]);
  let r = await h.api('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'ACCEPTED' } });
  assert.equal(r.status, 200, r.text);
  if (statusWanted === 'ACCEPTED') return order;
  r = await h.api('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'READY' } });
  assert.equal(r.status, 200, r.text);
  await query('UPDATE orders SET rider_id=$1 WHERE id=$2', [rider.id, order.id]);
  return order;
}

function startStream(orderId, token) {
  const controller = new AbortController();
  const events = [];
  const readerPromise = (async () => {
    const res = await fetch(`${h.getBaseUrl()}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    assert.equal(res.status, 200, `track status ${res.status}`);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data:'));
          if (dataLine) {
            try { events.push(JSON.parse(dataLine.slice(5).trim())); } catch (_) { /* ignore */ }
          }
        }
      }
    } catch (_) { /* aborted */ }
  })();

  async function waitFor(predicate, timeoutMs = 10000, label = 'event') {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = events.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for ${label}; events=${JSON.stringify(events.slice(-4))}`);
  }

  return { events, waitFor, stop: () => { controller.abort(); return readerPromise.catch(() => {}); } };
}

test('track rejects unauthorised and non-owner callers in the standard format', async () => {
  const order = await createOrderAt('PLACED');
  const noAuth = await h.api('GET', `/api/orders/${order.id}/track`);
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.body.error.code, 'UNAUTHORIZED');

  const asOther = await h.api('GET', `/api/orders/${order.id}/track`, { token: otherCustomer.token });
  assert.equal(asOther.status, 403);

  const missing = await h.api('GET', '/api/orders/00000000-0000-0000-0000-000000000321/track', { token: customer.token });
  assert.equal(missing.status, 404);
});

test('SSE emits status, rider location and ETA, updating as things change', async () => {
  const order = await createOrderAt('READY');

  // Rider pings a first location, then we open the stream.
  const locA = { lat: NEAR.lat + 0.01, lng: NEAR.lng + 0.01 };
  let r = await h.api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: locA });
  assert.equal(r.status, 200, r.text);

  const stream = startStream(order.id, customer.token);
  try {
    const first = await stream.waitFor((e) => e.status === 'READY', 10000, 'READY snapshot');
    assert.equal(first.id, order.id);
    assert.equal(first.rider_id, rider.id);
    assert.ok(first.rider_location, 'rider_location present');
    assert.ok(Math.abs(first.rider_location.lat - locA.lat) < 0.001);
    assert.ok(Math.abs(first.rider_location.lng - locA.lng) < 0.001);
    assert.equal(typeof first.eta_seconds, 'number');
    assert.ok(first.eta_seconds > 0);
    assert.equal(typeof first.eta_minutes, 'number');

    // Rider moves: a later event must carry the new position.
    const locB = { lat: NEAR.lat + 0.02, lng: NEAR.lng + 0.005 };
    r = await h.api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: locB });
    assert.equal(r.status, 200);
    const moved = await stream.waitFor(
      (e) => e.rider_location && Math.abs(e.rider_location.lat - locB.lat) < 0.001,
      10000, 'moved rider location'
    );
    assert.equal(moved.status, 'READY');

    // Pickup and delivery flow through the stream.
    r = await h.api('POST', `/api/orders/${order.id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });
    assert.equal(r.status, 200, r.text);
    const picked = await stream.waitFor((e) => e.status === 'PICKED_UP', 10000, 'PICKED_UP snapshot');
    assert.equal(typeof picked.eta_seconds, 'number');

    r = await h.api('POST', `/api/orders/${order.id}/status`, { token: rider.token, body: { status: 'DELIVERED' } });
    assert.equal(r.status, 200, r.text);
    const delivered = await stream.waitFor((e) => e.status === 'DELIVERED', 10000, 'DELIVERED snapshot');
    assert.equal(delivered.eta_seconds, 0);
  } finally {
    await stream.stop();
  }
});

test('a PLACED order tracked by its owner reports PLACED with null rider location', async () => {
  const order = await createOrderAt('READY');
  // Fresh unassigned order:
  seq += 1;
  const created = await h.api('POST', '/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': `track-placed-${seq}` },
    body: { restaurant_id: restaurant.id, total: 100 },
  });
  assert.equal(created.status, 201);
  const stream = startStream(created.body.id, restaurant.token);
  try {
    const ev = await stream.waitFor((e) => e.status === 'PLACED', 8000, 'PLACED snapshot');
    assert.equal(ev.rider_location, null);
    assert.equal(typeof ev.eta_seconds, 'number');
  } finally {
    await stream.stop();
  }
  void order;
});
