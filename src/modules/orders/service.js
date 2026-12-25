'use strict';

const { query } = require('../../common/db');
const { validation, forbidden, notFound, apiError } = require('../../common/errors');
const { isUuid, extractLatLng } = require('../../common/validate');

function numOrNull(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function publicOrder(row) {
  if (!row) return null;
  const total = Number(row.total || 0);
  return {
    id: row.id,
    status: row.status,
    total,
    total_amount: total,
    amount: total,
    currency: row.currency || 'INR',
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id || null,
    assigned_rider_id: row.rider_id || null,
    payment_status: row.payment_status,
    paid: row.payment_status === 'paid',
    items: row.items || [],
    delivery_lat: numOrNull(row.delivery_lat),
    delivery_lng: numOrNull(row.delivery_lng),
    delivery_address: row.delivery_address || null,
    idempotency_key: row.idempotency_key || null,
    accepted_at: row.accepted_at || null,
    ready_at: row.ready_at || null,
    picked_up_at: row.picked_up_at || null,
    delivered_at: row.delivered_at || null,
    cancelled_at: row.cancelled_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function pickField(obj, names) {
  for (const n of names) {
    if (obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
  }
  return undefined;
}

function parseItems(rawItems, hasExplicitTotal) {
  if (rawItems === undefined || rawItems === null) return { items: [], computedTotal: null };
  if (!Array.isArray(rawItems)) throw validation('items must be an array');
  let computedTotal = 0;
  const items = rawItems.map((raw, idx) => {
    if (!raw || typeof raw !== 'object') throw validation(`items[${idx}] must be an object`);
    const priceRaw = pickField(raw, ['price', 'unit_price', 'unitPrice', 'amount', 'cost']);
    const qtyRaw = pickField(raw, ['qty', 'quantity', 'count']);
    const qty = qtyRaw === undefined ? 1 : Number(qtyRaw);
    if (!Number.isFinite(qty) || qty <= 0) throw validation(`items[${idx}].qty must be a positive number`);
    let price = null;
    if (priceRaw !== undefined) {
      price = Number(priceRaw);
      if (!Number.isFinite(price) || price < 0) throw validation(`items[${idx}].price must be a non-negative number`);
    } else if (!hasExplicitTotal) {
      throw validation(`items[${idx}].price is required`);
    }
    if (price !== null) computedTotal += price * qty;
    return {
      id: raw.id || raw.sku || raw.product_id || null,
      name: raw.name || raw.title || null,
      price,
      qty,
      quantity: qty,
    };
  });
  // Avoid 0.1+0.2 style float noise in money totals.
  computedTotal = Math.round(computedTotal * 100) / 100;
  return { items, computedTotal: rawItems.length ? computedTotal : null };
}

function deliveryCoords(body) {
  const direct = {
    lat: pickField(body, ['delivery_lat', 'drop_lat', 'dropoff_lat', 'address_lat', 'dest_lat']),
    lng: pickField(body, ['delivery_lng', 'drop_lng', 'dropoff_lng', 'address_lng', 'dest_lng', 'delivery_lon']),
  };
  if (direct.lat !== undefined && direct.lng !== undefined) {
    return { lat: Number(direct.lat), lng: Number(direct.lng) };
  }
  const nestedSources = [body.delivery_location, body.delivery, body.drop, body.dropoff, body.destination, body.location, body.address];
  for (const src of nestedSources) {
    if (src && typeof src === 'object') {
      const coords = extractLatLng(src);
      if (coords) return coords;
    }
  }
  // Bare {lat,lng} on the order body means the drop-off point.
  return extractLatLng(body);
}

async function createOrder(user, body, idempotencyKey) {
  if (user.role !== 'customer' && user.role !== 'admin') {
    throw forbidden('Only customers can create orders');
  }

  const restaurantId = pickField(body, ['restaurant_id', 'restaurantId', 'restaurant']);
  if (!restaurantId || !isUuid(String(restaurantId))) {
    throw validation('restaurant_id is required and must be a valid id');
  }

  let customerId = user.id;
  const bodyCustomerId = pickField(body, ['customer_id', 'customerId', 'customer']);
  if (bodyCustomerId && user.role === 'admin') {
    if (!isUuid(String(bodyCustomerId))) throw validation('customer_id must be a valid id');
    customerId = String(bodyCustomerId);
  }

  const restaurantRes = await query('SELECT * FROM users WHERE id = $1', [restaurantId]);
  const restaurant = restaurantRes.rows[0];
  if (!restaurant || restaurant.role !== 'restaurant') {
    throw notFound('Restaurant not found');
  }
  if (user.role === 'admin' && customerId !== user.id) {
    const custRes = await query('SELECT id FROM users WHERE id = $1 AND role = $2', [customerId, 'customer']);
    if (!custRes.rows[0]) throw notFound('Customer not found');
  }

  const explicitTotalRaw = pickField(body, ['total', 'total_amount', 'totalAmount', 'amount', 'grand_total']);
  let explicitTotal = null;
  if (explicitTotalRaw !== undefined) {
    explicitTotal = Number(explicitTotalRaw);
    if (!Number.isFinite(explicitTotal) || explicitTotal < 0) {
      throw validation('total must be a non-negative number');
    }
    explicitTotal = Math.round(explicitTotal * 100) / 100;
  }

  const rawItems = pickField(body, ['items', 'order_items', 'orderItems', 'line_items']);
  const { items, computedTotal } = parseItems(rawItems, explicitTotal !== null);
  const total = explicitTotal !== null ? explicitTotal : (computedTotal !== null ? computedTotal : 0);

  const coords = deliveryCoords(body);
  if (coords && (!Number.isFinite(coords.lat) || coords.lat < -90 || coords.lat > 90
      || !Number.isFinite(coords.lng) || coords.lng < -180 || coords.lng > 180)) {
    throw validation('delivery lat/lng out of range');
  }
  const deliveryAddressRaw = pickField(body, ['delivery_address', 'deliveryAddress', 'address']);
  const deliveryAddress = typeof deliveryAddressRaw === 'string' ? deliveryAddressRaw : null;
  const currency = typeof body.currency === 'string' && body.currency ? body.currency : 'INR';

  const key = idempotencyKey ? String(idempotencyKey).slice(0, 200) : null;

  const insertSql = `
    INSERT INTO orders (customer_id, restaurant_id, status, total, currency, items,
                        delivery_lat, delivery_lng, delivery_address, idempotency_key)
    VALUES ($1,$2,'PLACED',$3,$4,$5::jsonb,$6,$7,$8,$9)`;

  if (key) {
    // Atomic: under parallel retries exactly one INSERT wins the unique
    // index; the others insert nothing and then read the winner's row.
    // (ON CONFLICT belongs before RETURNING in Postgres syntax.)
    const inserted = await query(
      `${insertSql} ON CONFLICT (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING *`,
      [customerId, restaurantId, total, currency, JSON.stringify(items),
       coords ? coords.lat : null, coords ? coords.lng : null, deliveryAddress, key]
    );
    if (inserted.rows[0]) return { order: publicOrder(inserted.rows[0]), created: true };
    const existing = await query(
      'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
      [customerId, key]
    );
    if (existing.rows[0]) return { order: publicOrder(existing.rows[0]), created: false };
    // Extremely unlikely race-window fallback (row deleted mid-flight): retry once plainly.
    const retry = await query(`${insertSql} RETURNING *`, [customerId, restaurantId, total, currency, JSON.stringify(items),
      coords ? coords.lat : null, coords ? coords.lng : null, deliveryAddress, key]);
    return { order: publicOrder(retry.rows[0]), created: true };
  }

  const inserted = await query(`${insertSql} RETURNING *`, [customerId, restaurantId, total, currency, JSON.stringify(items),
    coords ? coords.lat : null, coords ? coords.lng : null, deliveryAddress, null]);
  return { order: publicOrder(inserted.rows[0]), created: true };
}

// Who may look at this order? Owner customer / owner restaurant / assigned
// rider / admin. Everyone else gets 403 (existence is not secret here).
function assertCanView(user, order) {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customer_id === user.id) return;
  if (user.role === 'restaurant' && order.restaurant_id === user.id) return;
  if (user.role === 'rider' && order.rider_id === user.id) return;
  throw forbidden('You do not have access to this order');
}

async function getOrderById(id) {
  if (!isUuid(String(id))) return null;
  const res = await query('SELECT * FROM orders WHERE id = $1', [id]);
  return res.rows[0] || null;
}

async function getOrderForUser(user, id) {
  const order = await getOrderById(id);
  if (!order) throw notFound('Order not found');
  assertCanView(user, order);
  return order;
}

async function listOrdersForUser(user, filters = {}) {
  const clauses = [];
  const params = [];
  const add = (sql, val) => { params.push(val); clauses.push(sql.replace('$?', `$${params.length}`)); };

  if (user.role === 'customer') add('customer_id = $?', user.id);
  else if (user.role === 'restaurant') add('restaurant_id = $?', user.id);
  else if (user.role === 'rider') add('rider_id = $?', user.id);
  // admin: no owner clause (all orders)

  if (filters.status) {
    const status = String(filters.status).toUpperCase();
    const allowed = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];
    if (!allowed.includes(status)) throw validation(`status must be one of: ${allowed.join(', ')}`);
    add('status = $?', status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await query(`SELECT * FROM orders ${where} ORDER BY created_at DESC LIMIT 200`, params);
  return res.rows.map(publicOrder);
}

// ---------------------------------------------------------------------------
// Status machine
//   PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED   (+ CANCELLED)
// Forward moves are single steps by a specific role (see README table).
// Cancellation rules are documented in README/ARCHITECTURE.md.
// ---------------------------------------------------------------------------

const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];
const NEXT_STATUS = { PLACED: 'ACCEPTED', ACCEPTED: 'READY', READY: 'PICKED_UP', PICKED_UP: 'DELIVERED' };
const STATUS_TIMESTAMP = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at',
};

function normalizeStatus(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    throw validation('status is required');
  }
  let s = String(raw).trim().toUpperCase().replace(/[\s-]+/g, '_');
  const synonyms = {
    PICKEDUP: 'PICKED_UP', PICKED: 'PICKED_UP', OUT_FOR_DELIVERY: 'PICKED_UP', IN_TRANSIT: 'PICKED_UP',
    READY_FOR_PICKUP: 'READY', READY_FOR_PICK_UP: 'READY', PREPARED: 'READY',
    CANCELED: 'CANCELLED', CANCEL: 'CANCELLED',
  };
  if (synonyms[s]) s = synonyms[s];
  if (!STATUSES.includes(s)) {
    throw validation(`status must be one of: ${STATUSES.join(', ')}`);
  }
  return s;
}

function invalidTransition(from, to) {
  return apiError(409, 'INVALID_STATUS_TRANSITION', `Cannot move order from ${from} to ${to}`);
}

async function changeStatus(user, orderId, targetRaw, body = {}) {
  const target = normalizeStatus(targetRaw);
  const order = await getOrderById(orderId);
  if (!order) throw notFound('Order not found');

  if (target === 'CANCELLED') {
    return cancelOrder(user, order, body);
  }

  // Forward move: legal only as the single next step from the current state.
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED' || NEXT_STATUS[order.status] !== target) {
    throw invalidTransition(order.status, target);
  }

  // Role + ownership for this step.
  if (target === 'ACCEPTED' || target === 'READY') {
    if (user.role !== 'restaurant') throw forbidden(`Only the restaurant can move an order to ${target}`);
    if (order.restaurant_id !== user.id) throw forbidden('Only the owning restaurant can do this');
  } else if (target === 'PICKED_UP' || target === 'DELIVERED') {
    if (user.role !== 'rider') throw forbidden(`Only the assigned rider can move an order to ${target}`);
    if (!order.rider_id || order.rider_id !== user.id) throw forbidden('Only the assigned rider can do this');
  }

  // Payment gate: a restaurant may only accept a paid order.
  if (target === 'ACCEPTED' && order.payment_status !== 'paid') {
    throw apiError(402, 'PAYMENT_REQUIRED', 'Order must be paid before the restaurant can accept it');
  }

  const tsColumn = STATUS_TIMESTAMP[target];
  const result = await query(
    `UPDATE orders SET status = $1, ${tsColumn} = now(), updated_at = now()
     WHERE id = $2 AND status = $3
     RETURNING *`,
    [target, order.id, order.status]
  );
  if (!result.rows[0]) throw invalidTransition(order.status, target); // lost a race

  // Becoming READY is what starts dispatch — but only as a queue job,
  // never matching work inside this HTTP request. If Redis is briefly
  // unreachable the worker's retry scan picks the order up anyway.
  if (target === 'READY') {
    try {
      const { enqueueDispatch } = require('../dispatch/queue');
      await enqueueDispatch(order.id);
    } catch (err) {
      console.error('Could not enqueue dispatch for order', order.id, err.message);
    }
  }
  return publicOrder(result.rows[0]);
}

async function cancelOrder(user, order, body) {
  // Ownership/role first (403), then state rules (409).
  if (user.role === 'customer') {
    if (order.customer_id !== user.id) throw forbidden('You can only cancel your own orders');
  } else if (user.role === 'restaurant') {
    if (order.restaurant_id !== user.id) throw forbidden('You can only cancel your own orders');
  } else if (user.role === 'rider') {
    throw forbidden('Riders cannot cancel orders');
  } else if (user.role !== 'admin') {
    throw forbidden('You cannot cancel this order');
  }

  const cancellableByRole = {
    customer: ['PLACED', 'ACCEPTED'],
    restaurant: ['PLACED', 'ACCEPTED'],
    admin: ['PLACED', 'ACCEPTED', 'READY'],
    rider: [],
  };
  if (!cancellableByRole[user.role].includes(order.status)) {
    throw invalidTransition(order.status, 'CANCELLED');
  }

  const reasonRaw = body && (body.reason || body.cancellation_reason || body.cancel_reason);
  const reason = typeof reasonRaw === 'string' ? reasonRaw.slice(0, 500) : null;

  const result = await query(
    `UPDATE orders
     SET status = 'CANCELLED', cancelled_at = now(), updated_at = now(),
         cancelled_by = $1, cancellation_reason = $2
     WHERE id = $3 AND status = $4
     RETURNING *`,
    [`${user.role}:${user.id}`, reason, order.id, order.status]
  );
  if (!result.rows[0]) throw invalidTransition(order.status, 'CANCELLED');
  // A cancelled order must not be offered any more.
  try {
    await query(
      `UPDATE rider_offers SET status = 'cancelled', updated_at = now()
       WHERE order_id = $1 AND status = 'pending'`,
      [order.id]
    );
  } catch (err) {
    console.error('Could not cancel offers for order', order.id, err.message);
  }
  return publicOrder(result.rows[0]);
}

module.exports = { createOrder, getOrderById, getOrderForUser, listOrdersForUser, publicOrder, assertCanView, changeStatus, normalizeStatus, STATUSES };
