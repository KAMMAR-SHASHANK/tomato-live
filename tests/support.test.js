'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const h = require('./_helper');
const { query } = require('../src/common/db');
const config = require('../src/common/config');

const NEAR = { lat: 12.9716, lng: 77.5946 };
let customer; let otherCustomer; let restaurant; let rider; let admin;
let seq = 0;

test.before(async () => {
  await h.startServer();
  await h.resetDb();
  customer = await h.registerUser('customer');
  otherCustomer = await h.registerUser('customer');
  restaurant = await h.registerUser('restaurant', { lat: NEAR.lat, lng: NEAR.lng });
  rider = await h.registerUser('rider', { lat: NEAR.lat, lng: NEAR.lng });
  admin = await h.registerUser('admin');
});
test.after(async () => { await h.stopAll(); });

async function makeOrder({ status = 'PLACED', ageMin = 0, stageAgeMin = 0, paid = true, assigned = false } = {}) {
  seq += 1;
  const created = await h.api('POST', '/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': `support-${seq}-${Date.now()}` },
    body: { restaurant_id: restaurant.id, total: 250, delivery_lat: NEAR.lat + 0.02, delivery_lng: NEAR.lng + 0.02 },
  });
  assert.equal(created.status, 201, created.text);
  const id = created.body.id;
  if (paid) await query(`UPDATE orders SET payment_status='paid', paid_at=now() WHERE id=$1`, [id]);
  if (status !== 'PLACED') {
    await h.api('POST', `/api/orders/${id}/status`, { token: restaurant.token, body: { status: 'ACCEPTED' } });
  }
  if (status === 'READY' || status === 'PICKED_UP') {
    await h.api('POST', `/api/orders/${id}/status`, { token: restaurant.token, body: { status: 'READY' } });
  }
  if (assigned || status === 'PICKED_UP') {
    await query('UPDATE orders SET rider_id=$1 WHERE id=$2', [rider.id, id]);
  }
  if (status === 'PICKED_UP') {
    await h.api('POST', `/api/orders/${id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });
  }
  // Age the relevant timestamps to simulate a stuck order.
  if (ageMin) await query(`UPDATE orders SET created_at = now() - ($1::int * INTERVAL '1 minute') WHERE id=$2`, [ageMin, id]);
  if (stageAgeMin) {
    await query(
      `UPDATE orders SET accepted_at = COALESCE(accepted_at, now()) - ($1::int * INTERVAL '1 minute'),
                          ready_at = CASE WHEN status IN ('READY','PICKED_UP') THEN COALESCE(ready_at, now()) - ($1::int * INTERVAL '1 minute') ELSE ready_at END,
                          picked_up_at = CASE WHEN status='PICKED_UP' THEN COALESCE(picked_up_at, now()) - ($1::int * INTERVAL '1 minute') ELSE picked_up_at END
       WHERE id=$2`,
      [stageAgeMin, id]
    );
  }
  const got = await h.api('GET', `/api/orders/${id}`, { token: admin.token });
  return got.body;
}

function ask(token, body) {
  return h.api('POST', '/api/support/ask', { token, body });
}

test('"where is my order?" answers with the real latest status (no invented state)', async () => {
  await h.resetDb();
  customer = await h.registerUser('customer');
  restaurant = await h.registerUser('restaurant', { lat: NEAR.lat, lng: NEAR.lng });
  rider = await h.registerUser('rider');

  const placed = await makeOrder({ status: 'PLACED' });
  const res = await ask(customer.token, { question: 'where is my order?' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.order_id, placed.id);
  assert.equal(res.body.status, 'PLACED');
  assert.ok(res.body.answer.includes('PLACED'));
  assert.ok(res.body.tools_used.includes('get_order_status'));

  const ready = await makeOrder({ status: 'READY', assigned: true });
  await h.api('POST', `/api/riders/${rider.id}/location`, {
    token: rider.token, body: { lat: NEAR.lat + 0.01, lng: NEAR.lng + 0.01 },
  });
  const res2 = await ask(customer.token, { question: 'where is my order?', order_id: ready.id });
  assert.equal(res2.status, 200, res2.text);
  assert.equal(res2.body.status, 'READY');
  assert.ok(res2.body.answer.includes('12.9816'), `answer should carry rider coords: ${res2.body.answer}`);
  assert.ok(res2.body.rider_location);
});

test('"why is it late?" classifies PREPARATION_DELAY for a stuck accepted order', async () => {
  const stuck = await makeOrder({ status: 'ACCEPTED', stageAgeMin: 35 });
  const res = await ask(customer.token, { question: 'why is it late?', order_id: stuck.id });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.status, 'ACCEPTED');
  assert.equal(res.body.delay.is_delayed, true);
  assert.equal(res.body.delay.reason, 'PREPARATION_DELAY');
  assert.ok(/prepar/i.test(res.body.answer), res.body.answer);
});

test('unpaid stuck order classifies as AWAITING_PAYMENT; ready-unassigned as AWAITING_RIDER', async () => {
  const unpaid = await makeOrder({ status: 'PLACED', paid: false, ageMin: 20 });
  let res = await ask(customer.token, { question: 'why is it late?', order_id: unpaid.id });
  assert.equal(res.body.delay.reason, 'AWAITING_PAYMENT');

  const ready = await makeOrder({ status: 'READY', assigned: false, stageAgeMin: 15 });
  res = await ask(customer.token, { question: 'why is it late?', order_id: ready.id });
  assert.equal(res.body.delay.reason, 'AWAITING_RIDER');
});

test('ownership: asking about someone else\'s order is 403; unknown order 404; no orders answers honestly', async () => {
  const mine = await makeOrder({ status: 'PLACED' });
  const asOther = await ask(otherCustomer.token, { question: 'where is my order?', order_id: mine.id });
  assert.equal(asOther.status, 403);
  assert.equal(asOther.body.error.code, 'FORBIDDEN');
  // And the leaked answer must not contain the status.
  assert.ok(!JSON.stringify(asOther.body).includes('"PLACED"'));

  const unknown = await ask(customer.token, { question: 'where is my order?', order_id: '00000000-0000-0000-0000-000000000424' });
  assert.equal(unknown.status, 404);

  const fresh = await h.registerUser('customer');
  const none = await ask(fresh.token, { question: 'where is my order?' });
  assert.equal(none.status, 200);
  assert.equal(none.body.order_id, null);
  assert.ok(/could not find|no order/i.test(none.body.answer), none.body.answer);

  const unauth = await h.api('POST', '/api/support/ask', { body: { question: 'where is my order?' } });
  assert.equal(unauth.status, 401);

  const empty = await ask(customer.token, { question: '' });
  assert.equal(empty.status, 400);
});

test('admin delays endpoint lists stuck orders with reasons; customers are forbidden', async () => {
  await makeOrder({ status: 'ACCEPTED', stageAgeMin: 40 });
  const asCustomer = await h.api('GET', '/api/admin/delays', { token: customer.token });
  assert.equal(asCustomer.status, 403);

  const asAdmin = await h.api('GET', '/api/admin/delays', { token: admin.token });
  assert.equal(asAdmin.status, 200, asAdmin.text);
  assert.ok(asAdmin.body.delays.length >= 1);
  const reasons = asAdmin.body.delays.map((d) => d.delay.reason);
  assert.ok(reasons.includes('PREPARATION_DELAY'), `reasons=${reasons.join(',')}`);
});

test('LLM path really uses tool calls (stub OpenAI server echoes the tool result)', async (t) => {
  const order = await makeOrder({ status: 'ACCEPTED' });
  const seen = { toolCallsOffered: null, toolResultsSeen: [] };

  const stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const payload = JSON.parse(raw || '{}');
      if (payload.tools) seen.toolCallsOffered = payload.tools.map((tool) => tool.function.name);
      const toolMessages = (payload.messages || []).filter((m) => m.role === 'tool');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (!toolMessages.length) {
        // First turn: ask for the order-status tool like a real model would.
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant', content: null,
              tool_calls: [{
                id: 'call_1', type: 'function',
                function: { name: 'get_order_status', arguments: JSON.stringify({ order_id: order.id }) },
              }],
            },
          }],
        }));
      } else {
        for (const m of toolMessages) seen.toolResultsSeen.push(JSON.parse(m.content));
        const status = toolMessages.map((m) => JSON.parse(m.content).status).find(Boolean);
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `StubLLM answer: your order status is ${status}.` } }],
        }));
      }
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const port = stub.address().port;

  const oldKey = config.openaiApiKey;
  const oldBase = config.openaiBaseUrl;
  config.openaiApiKey = 'test-key';
  config.openaiBaseUrl = `http://127.0.0.1:${port}/v1`;
  try {
    const res = await ask(customer.token, { question: 'where is my order?', order_id: order.id });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.source, 'llm-tools');
    assert.ok(res.body.answer.includes('ACCEPTED'), res.body.answer);
    assert.equal(res.body.status, 'ACCEPTED');
    assert.ok(seen.toolCallsOffered.includes('get_order_status'));
    assert.ok(seen.toolResultsSeen.some((r) => r.status === 'ACCEPTED'), 'stub model received the real tool result');
  } finally {
    config.openaiApiKey = oldKey;
    config.openaiBaseUrl = oldBase;
    await new Promise((r) => stub.close(r));
  }
  t.diagnostic('stub LLM tool-call round trip verified');
});
