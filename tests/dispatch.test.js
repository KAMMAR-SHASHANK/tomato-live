'use strict';

// Dispatch integration tests against real Postgres + Redis + BullMQ.
// OFFER_TTL_SECONDS=3 in tests (see _helper) so expiry is observable
// without waiting 30s; the production default is 30s.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./_helper');
const { query } = require('../src/common/db');
const { redis, KEYS } = require('../src/common/redis');

const SECRET = 'whsec_aiopen_r2_test';
const NEAR = { lat: 12.9716, lng: 77.5946 };
let seq = 0;

test.before(async () => {
  await h.startServer();
  await h.startWorker();
  await h.resetDb();
});
test.after(async () => { await h.stopAll(); });

async function makeRestaurant() {
  return h.registerUser('restaurant', { lat: NEAR.lat, lng: NEAR.lng });
}
async function makeCustomer() { return h.registerUser('customer'); }

async function makeRider({ capacity = 2, at = NEAR, online = true } = {}) {
  const rider = await h.registerUser('rider', { capacity, lat: at.lat, lng: at.lng });
  if (online) {
    const res = await h.api('POST', `/api/riders/${rider.id}/location`, {
      token: rider.token, body: { lat: at.lat, lng: at.lng },
    });
    assert.equal(res.status, 200, res.text);
  }
  return rider;
}

async function createPaidReadyOrder(customer, restaurant, total = 400) {
  seq += 1;
  const created = await h.api('POST', '/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': `dispatch-${seq}-${Date.now()}` },
    body: { restaurant_id: restaurant.id, total, delivery_lat: NEAR.lat + 0.02, delivery_lng: NEAR.lng + 0.02 },
  });
  assert.equal(created.status, 201, created.text);
  const order = created.body;

  const raw = JSON.stringify({
    id: `evt_dispatch_${seq}_${Date.now()}`, type: 'payment.succeeded',
    data: { order_id: order.id, amount: total },
  });
  const t = Math.floor(Date.now() / 1000);
  const sig = `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;
  const paid = await h.api('POST', '/api/payments/webhook', { body: raw, headers: { 'X-Signature': sig } });
  assert.equal(paid.status, 200, paid.text);

  let r = await h.api('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'ACCEPTED' } });
  assert.equal(r.status, 200, r.text);
  r = await h.api('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'READY' } });
  assert.equal(r.status, 200, r.text);
  return order;
}

async function pollOffers(rider, { timeoutMs = 12000, predicate = (offers) => offers.length > 0 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    const res = await h.api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    assert.equal(res.status, 200, res.text);
    last = res.body.offers;
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  return last;
}

function accept(rider, offerId) {
  return h.api('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token, body: {} });
}

test('nearest online rider gets the offer, accepts, picks up and delivers', async (t) => {
  await h.resetDb();
  const customer = await makeCustomer();
  const restaurant = await makeRestaurant();
  const nearRider = await makeRider({ at: { lat: NEAR.lat + 0.001, lng: NEAR.lng } });
  const farRider = await makeRider({ at: { lat: NEAR.lat + 0.09, lng: NEAR.lng } }); // ~10 km

  const order = await createPaidReadyOrder(customer, restaurant);

  const nearOffers = await pollOffers(nearRider);
  assert.equal(nearOffers.length, 1);
  assert.equal(nearOffers[0].order_id, order.id);
  assert.ok(nearOffers[0].offer_id);

  const farOffers = await pollOffers(farRider, { timeoutMs: 1500 });
  assert.equal(farOffers.length, 0, 'far rider must not be offered while near offer is live');

  const accepted = await accept(nearRider, nearOffers[0].offer_id);
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.body.rider_id, nearRider.id);
  assert.equal(accepted.body.status, 'READY'); // assigned, awaiting pickup

  const after = await pollOffers(nearRider, { timeoutMs: 1000 });
  assert.equal(after.length, 0);

  let r = await h.api('POST', `/api/orders/${order.id}/status`, { token: nearRider.token, body: { status: 'PICKED_UP' } });
  assert.equal(r.status, 200, r.text);
  r = await h.api('POST', `/api/orders/${order.id}/status`, { token: nearRider.token, body: { status: 'DELIVERED' } });
  assert.equal(r.status, 200, r.text);
});

test('offline (silent >60s) nearest rider is skipped for the next online rider', async () => {
  await h.resetDb();
  const customer = await makeCustomer();
  const restaurant = await makeRestaurant();
  const silentRider = await makeRider({ at: { lat: NEAR.lat + 0.001, lng: NEAR.lng } });
  const onlineRider = await makeRider({ at: { lat: NEAR.lat + 0.02, lng: NEAR.lng } });
  // Age the near rider's last_seen past the 60s online window.
  await redis.zadd(KEYS.ridersLastSeen, Math.floor(Date.now() / 1000) - 61, silentRider.id);

  const order = await createPaidReadyOrder(customer, restaurant);
  const offers = await pollOffers(onlineRider);
  assert.equal(offers[0].order_id, order.id);
  const accepted = await accept(onlineRider, offers[0].offer_id);
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.body.rider_id, onlineRider.id);
});

test('offer expires after TTL, next rider is tried, and a late accept fails', async () => {
  await h.resetDb();
  const customer = await makeCustomer();
  const restaurant = await makeRestaurant();
  const first = await makeRider({ at: { lat: NEAR.lat + 0.001, lng: NEAR.lng } });
  const second = await makeRider({ at: { lat: NEAR.lat + 0.02, lng: NEAR.lng } });

  const order = await createPaidReadyOrder(customer, restaurant);
  const firstOffers = await pollOffers(first);
  assert.equal(firstOffers[0].order_id, order.id);
  const firstOfferId = firstOffers[0].offer_id;
  // first rider never responds...

  const secondOffers = await pollOffers(second, { timeoutMs: 20000 });
  assert.equal(secondOffers.length, 1, 'second rider should be offered after expiry');
  assert.equal(secondOffers[0].order_id, order.id);

  const late = await accept(first, firstOfferId);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');

  const accepted = await accept(second, secondOffers[0].offer_id);
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.body.rider_id, second.id);
});

test('parallel accepts of one offer: exactly one wins, rider assigned once', async () => {
  await h.resetDb();
  const customer = await makeCustomer();
  const restaurant = await makeRestaurant();
  const rider = await makeRider({});
  const order = await createPaidReadyOrder(customer, restaurant);
  const offers = await pollOffers(rider);
  const offerId = offers[0].offer_id;

  const results = await Promise.all(Array.from({ length: 10 }, () => accept(rider, offerId)));
  const wins = results.filter((r) => r.status === 200);
  const losses = results.filter((r) => r.status === 409);
  assert.equal(wins.length, 1, `expected exactly 1 win, statuses: ${results.map((r) => r.status).join(',')}`);
  assert.equal(wins.length + losses.length, 10);

  const row = await query('SELECT rider_id, status FROM orders WHERE id=$1', [order.id]);
  assert.equal(row.rows[0].rider_id, rider.id);
  const acceptedOffers = await query(
    `SELECT count(*)::int AS c FROM rider_offers WHERE order_id=$1 AND status='accepted'`, [order.id]
  );
  assert.equal(acceptedOffers.rows[0].c, 1);
});

test('parallel accepts never exceed rider capacity (capacity 1, two live offers)', async () => {
  await h.resetDb();
  // Pause the worker while hand-creating offers, so dispatch cannot
  // race the setup; it is restarted in `finally`.
  const workerMod = require('../src/modules/dispatch/worker');
  await workerMod.stopDispatchWorker();
  try {
    const customer = await makeCustomer();
    const restaurant = await makeRestaurant();
    const rider = await makeRider({ capacity: 1 });
    const order1 = await createPaidReadyOrder(customer, restaurant);
    const order2 = await createPaidReadyOrder(customer, restaurant);

    // Two genuinely live offers for the same capacity-1 rider, created
    // directly (dispatch soft-limits pending offers, so creative races
    // like this are exactly what the accept transaction must police).
    const mk = async (orderId) => {
      const ins = await query(
        `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
         VALUES ($1,$2,'pending', now() + INTERVAL '60 seconds') RETURNING id`,
        [orderId, rider.id]
      );
      return ins.rows[0].id;
    };
    const offer1 = await mk(order1.id);
    const offer2 = await mk(order2.id);

    const [r1, r2] = await Promise.all([accept(rider, offer1), accept(rider, offer2)]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 409], `expected one win one loss, got ${r1.status}/${r2.status} ${r1.text} ${r2.text}`);
    const loser = r1.status === 409 ? r1 : r2;
    assert.equal(loser.body.error.code, 'CAPACITY_EXCEEDED');

    const active = await query(
      `SELECT count(*)::int AS c FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')`,
      [rider.id]
    );
    assert.equal(active.rows[0].c, 1);
  } finally {
    workerMod.startDispatchWorker();
  }
});

test('rider outside the dispatch radius gets nothing until they move inside it (retry)', async () => {
  await h.resetDb();
  const customer = await makeCustomer();
  const restaurant = await makeRestaurant();
  const rider = await makeRider({ at: { lat: NEAR.lat + 0.5, lng: NEAR.lng } }); // ~55 km away

  const order = await createPaidReadyOrder(customer, restaurant);
  const none = await pollOffers(rider, { timeoutMs: 4000 });
  assert.equal(none.length, 0);

  // Rider rides into the area and pings; the retry scan must match them.
  const moved = await h.api('POST', `/api/riders/${rider.id}/location`, {
    token: rider.token, body: { lat: NEAR.lat + 0.005, lng: NEAR.lng },
  });
  assert.equal(moved.status, 200);
  const offers = await pollOffers(rider, { timeoutMs: 20000 });
  assert.equal(offers.length, 1);
  assert.equal(offers[0].order_id, order.id);
});

test('admin cancelling a READY order cancels its pending offer', async () => {
  await h.resetDb();
  const customer = await makeCustomer();
  const restaurant = await makeRestaurant();
  const admin = await h.registerUser('admin');
  const rider = await makeRider({});
  const order = await createPaidReadyOrder(customer, restaurant);
  const offers = await pollOffers(rider);
  const offerId = offers[0].offer_id;

  const cancelled = await h.api('POST', `/api/orders/${order.id}/status`, {
    token: admin.token, body: { status: 'CANCELLED', reason: 'customer asked' },
  });
  assert.equal(cancelled.status, 200, cancelled.text);

  const after = await pollOffers(rider, { timeoutMs: 1200 });
  assert.equal(after.length, 0);
  const late = await accept(rider, offerId);
  assert.equal(late.status, 409);

  const offerRow = await query('SELECT status FROM rider_offers WHERE id=$1', [offerId]);
  assert.equal(offerRow.rows[0].status, 'cancelled');
});

test('offer endpoints enforce ownership and roles', async () => {
  await h.resetDb();
  const riderA = await makeRider({ at: { lat: NEAR.lat + 0.001, lng: NEAR.lng } });
  const riderB = await makeRider({ at: { lat: NEAR.lat + 0.02, lng: NEAR.lng } });
  const customer = await makeCustomer();

  const offersB = await h.api('GET', `/api/riders/${riderA.id}/offers`, { token: riderB.token });
  assert.equal(offersB.status, 403);

  const offersCustomer = await h.api('GET', `/api/riders/${riderA.id}/offers`, { token: customer.token });
  assert.equal(offersCustomer.status, 403);

  const noAuth = await h.api('GET', `/api/riders/${riderA.id}/offers`);
  assert.equal(noAuth.status, 401);

  const missingOffer = await accept(riderA, '00000000-0000-0000-0000-000000000999');
  assert.equal(missingOffer.status, 404);
});
