'use strict';

const crypto = require('crypto');
const { query, withTransaction } = require('../../common/db');
const config = require('../../common/config');
const { apiError, validation, unauthorized, notFound } = require('../../common/errors');
const { isUuid } = require('../../common/validate');

// X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
function parseSignatureHeader(header) {
  if (!header || typeof header !== 'string') {
    throw unauthorized('Missing X-Signature header');
  }
  let t = null;
  let v1 = null;
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') t = value;
    if (key === 'v1') v1 = value;
  }
  if (!t || !v1 || !/^\d+$/.test(t)) {
    throw unauthorized('Malformed X-Signature header');
  }
  return { t, v1 };
}

function verifySignature(rawBody, header) {
  const { t, v1 } = parseSignatureHeader(header);
  const timestamp = Number(t);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestamp) > config.webhookToleranceSeconds) {
    throw apiError(401, 'SIGNATURE_EXPIRED', 'Webhook timestamp is outside the tolerance window');
  }
  const expectedHex = crypto
    .createHmac('sha256', config.webhookSecret)
    .update(`${t}.${rawBody}`)
    .digest('hex');

  let provided;
  let expected;
  try {
    provided = Buffer.from(v1, 'hex');
    expected = Buffer.from(expectedHex, 'hex');
  } catch (_) {
    throw unauthorized('Invalid webhook signature');
  }
  // timingSafeEqual throws on different lengths, so check first. The hex
  // re-encode check also rejects non-hex / odd-length garbage.
  if (provided.length !== expected.length || provided.toString('hex') !== String(v1).toLowerCase()) {
    throw unauthorized('Invalid webhook signature');
  }
  if (!crypto.timingSafeEqual(provided, expected)) {
    throw unauthorized('Invalid webhook signature');
  }
}

function toCents(value) {
  return Math.round(Number(value) * 100);
}

function pick(obj, names) {
  for (const n of names) {
    if (obj && obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
  }
  return undefined;
}

// Verify-then-process. Signature problems are 401s; a wrong amount is a
// 422 and is NOT recorded, so a corrected retry with the same event id
// can still succeed. A recorded event id is acknowledged forever after
// without doing the work twice.
async function handleWebhook(rawBody, signatureHeader) {
  verifySignature(rawBody, signatureHeader);

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch (_) {
    throw validation('Webhook body must be valid JSON');
  }

  const eventId = pick(event, ['id', 'event_id', 'eventId', 'payment_id']);
  const type = pick(event, ['type', 'event_type', 'eventType']);
  if (!eventId || !type) throw validation('Webhook body must include id and type');

  const data = (event.data && typeof event.data === 'object') ? event.data : event;
  const orderId = pick(data, ['order_id', 'orderId']);
  const amount = pick(data, ['amount', 'total']);

  if (String(type) !== 'payment.succeeded') {
    // Acknowledge other event types without touching orders. Still record
    // the id so each event is only ever "handled" once.
    await query(
      `INSERT INTO payment_events (id, order_id, type, amount) VALUES ($1,$2,$3,$4)
       ON CONFLICT (id) DO NOTHING`,
      [String(eventId), isUuid(String(orderId || '')) ? String(orderId) : null, String(type),
       amount !== undefined && Number.isFinite(Number(amount)) ? amount : null]
    );
    return { received: true, ignored: true, duplicate: false };
  }

  if (!orderId || !isUuid(String(orderId))) throw validation('data.order_id is required and must be a valid id');
  if (amount === undefined || !Number.isFinite(Number(amount)) || Number(amount) < 0) {
    throw validation('data.amount must be a non-negative number');
  }

  return withTransaction(async (client) => {
    const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const order = orderRes.rows[0];
    if (!order) throw notFound('Order not found');

    const inserted = await client.query(
      `INSERT INTO payment_events (id, order_id, type, amount) VALUES ($1,$2,$3,$4)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [String(eventId), String(orderId), String(type), amount]
    );
    if (!inserted.rows[0]) {
      // This event id was already handled: acknowledge, change nothing.
      return { received: true, duplicate: true, order_id: order.id, payment_status: order.payment_status, status: order.status };
    }

    if (toCents(order.total) !== toCents(amount)) {
      // Throwing rolls back the payment_events insert above on purpose.
      throw apiError(422, 'AMOUNT_MISMATCH', `Webhook amount ${amount} does not match order total ${order.total}`);
    }

    const updated = await client.query(
      `UPDATE orders
       SET payment_status = 'paid',
           paid_at = COALESCE(paid_at, now()),
           payment_event_id = $1,
           updated_at = now()
       WHERE id = $2
       RETURNING *`,
      [String(eventId), order.id]
    );
    const row = updated.rows[0];
    return {
      received: true,
      duplicate: false,
      order_id: row.id,
      payment_status: row.payment_status,
      status: row.status,
      total: Number(row.total),
    };
  });
}

module.exports = { handleWebhook, verifySignature, parseSignatureHeader };
