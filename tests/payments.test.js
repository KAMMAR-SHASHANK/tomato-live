'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./_helper');
const { query } = require('../src/common/db');

const SECRET = 'whsec_aiopen_r2_test';
let customer; let restaurant;
let seq = 0;

test.before(async () => {
  await h.startServer();
  await h.resetDb();
  customer = await h.registerUser('customer');
  restaurant = await h.registerUser('restaurant', { lat: 12.9716, lng: 77.5946 });
});
test.after(async () => { await h.stopAll(); });

async function createOrder(total) {
  seq += 1;
  const res = await h.api('POST', '/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': `pay-${seq}-${Date.now()}` },
    body: { restaurant_id: restaurant.id, total },
  });
  assert.equal(res.status, 201);
  return res.body;
}

function sign(rawBody, t = Math.floor(Date.now() / 1000), secret = SECRET) {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function sendWebhook(rawBody, signatureHeader) {
  return h.api('POST', '/api/payments/webhook', {
    body: rawBody,
    headers: signatureHeader ? { 'X-Signature': signatureHeader } : undefined,
  });
}

function succeededBody(orderId, amount, eventId) {
  return JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
}

test('restaurant cannot accept before payment; valid webhook unlocks accept', async () => {
  const order = await createOrder(500);

  const early = await h.api('POST', `/api/orders/${order.id}/status`, {
    token: restaurant.token, body: { status: 'ACCEPTED' },
  });
  assert.equal(early.status, 402);
  assert.equal(early.body.error.code, 'PAYMENT_REQUIRED');

  const raw = succeededBody(order.id, 500, `evt_${Date.now()}_ok`);
  const sent = await sendWebhook(raw, sign(raw));
  assert.equal(sent.status, 200, sent.text);
  assert.equal(sent.body.payment_status, 'paid');

  const got = await h.api('GET', `/api/orders/${order.id}`, { token: customer.token });
  assert.equal(got.body.payment_status, 'paid');
  assert.equal(got.body.paid, true);
  assert.equal(got.body.status, 'PLACED'); // payment alone does not accept

  const accepted = await h.api('POST', `/api/orders/${order.id}/status`, {
    token: restaurant.token, body: { status: 'ACCEPTED' },
  });
  assert.equal(accepted.status, 200);
});

test('forged signature, tampered body and missing header are rejected (401, unpaid)', async () => {
  const order = await createOrder(700);
  const raw = succeededBody(order.id, 700, `evt_${Date.now()}_forge`);

  const wrongSecret = await sendWebhook(raw, sign(raw, Math.floor(Date.now() / 1000), 'whsec_wrong'));
  assert.equal(wrongSecret.status, 401);
  assert.equal(wrongSecret.body.error.code, 'UNAUTHORIZED');

  // Sign one body, send another (classic tamper).
  const tampered = succeededBody(order.id, 1, `evt_${Date.now()}_forge`);
  const tamperSent = await sendWebhook(tampered, sign(raw));
  assert.equal(tamperSent.status, 401);

  const missing = await sendWebhook(raw, null);
  assert.equal(missing.status, 401);

  const malformed = await sendWebhook(raw, 'garbage-without-equals');
  assert.equal(malformed.status, 401);

  const got = await h.api('GET', `/api/orders/${order.id}`, { token: customer.token });
  assert.equal(got.body.payment_status, 'unpaid');
});

test('stale timestamps are rejected even with a valid signature (replay window)', async () => {
  const order = await createOrder(300);
  const raw = succeededBody(order.id, 300, `evt_${Date.now()}_stale`);
  const old = Math.floor(Date.now() / 1000) - 3600;
  const res = await sendWebhook(raw, sign(raw, old));
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'SIGNATURE_EXPIRED');

  const future = Math.floor(Date.now() / 1000) + 3600;
  const res2 = await sendWebhook(raw, sign(raw, future));
  assert.equal(res2.status, 401);

  const got = await h.api('GET', `/api/orders/${order.id}`, { token: customer.token });
  assert.equal(got.body.payment_status, 'unpaid');
});

test('each event is handled once: exact and re-signed replays are duplicates', async () => {
  const order = await createOrder(450);
  const eventId = `evt_${Date.now()}_dup`;
  const raw = succeededBody(order.id, 450, eventId);

  const first = await sendWebhook(raw, sign(raw));
  assert.equal(first.status, 200);
  assert.equal(first.body.duplicate, false);

  const replayExact = await sendWebhook(raw, sign(raw));
  assert.equal(replayExact.status, 200);
  assert.equal(replayExact.body.duplicate, true);

  // Same event id, fresh timestamp/signature (a provider retry).
  const later = Math.floor(Date.now() / 1000) + 5;
  const replayFresh = await sendWebhook(raw, sign(raw, later));
  assert.equal(replayFresh.status, 200);
  assert.equal(replayFresh.body.duplicate, true);

  const count = await query('SELECT count(*)::int AS c FROM payment_events WHERE id=$1', [eventId]);
  assert.equal(count.rows[0].c, 1);
});

test('amount mismatch is 422 and does not consume the event (corrected retry works)', async () => {
  const order = await createOrder(900);
  const eventId = `evt_${Date.now()}_amt`;
  const wrongRaw = succeededBody(order.id, 901, eventId);
  const wrong = await sendWebhook(wrongRaw, sign(wrongRaw));
  assert.equal(wrong.status, 422);
  assert.equal(wrong.body.error.code, 'AMOUNT_MISMATCH');

  let got = await h.api('GET', `/api/orders/${order.id}`, { token: customer.token });
  assert.equal(got.body.payment_status, 'unpaid');

  const rightRaw = succeededBody(order.id, 900, eventId);
  const right = await sendWebhook(rightRaw, sign(rightRaw));
  assert.equal(right.status, 200, right.text);

  got = await h.api('GET', `/api/orders/${order.id}`, { token: customer.token });
  assert.equal(got.body.payment_status, 'paid');
});

test('unknown order -> 404; other event types are acknowledged and ignored', async () => {
  const rawUnknown = succeededBody('00000000-0000-0000-0000-000000000777', 100, `evt_${Date.now()}_unk`);
  const unknown = await sendWebhook(rawUnknown, sign(rawUnknown));
  assert.equal(unknown.status, 404);

  const order = await createOrder(100);
  const failedRaw = JSON.stringify({
    id: `evt_${Date.now()}_failed`, type: 'payment.failed',
    data: { order_id: order.id, amount: 100 },
  });
  const failed = await sendWebhook(failedRaw, sign(failedRaw));
  assert.equal(failed.status, 200);
  assert.equal(failed.body.ignored, true);

  const got = await h.api('GET', `/api/orders/${order.id}`, { token: customer.token });
  assert.equal(got.body.payment_status, 'unpaid');
});
