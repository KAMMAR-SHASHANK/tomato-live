'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./_helper');
const { query } = require('../src/common/db');
const { redis, KEYS } = require('../src/common/redis');

let rider; let otherRider; let customer; let admin;

test.before(async () => {
  await h.startServer();
  await h.resetDb();
  rider = await h.registerUser('rider');
  otherRider = await h.registerUser('rider');
  customer = await h.registerUser('customer');
  admin = await h.registerUser('admin');
});
test.after(async () => { await h.stopAll(); });

test('rider posts location: stored in Redis GEO, last_seen and Postgres', async () => {
  const res = await h.api('POST', `/api/riders/${rider.id}/location`, {
    token: rider.token,
    body: { lat: 12.9716, lng: 77.5946 },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.online, true);
  assert.equal(res.body.lat, 12.9716);
  assert.equal(res.body.lng, 77.5946);

  const pos = await redis.geopos(KEYS.ridersGeo, rider.id);
  assert.ok(pos && pos[0]);
  // GEO returns [lng, lat] quantised to its geohash grid (~0.0002 deg).
  assert.ok(Math.abs(Number(pos[0][0]) - 77.5946) < 0.001);
  assert.ok(Math.abs(Number(pos[0][1]) - 12.9716) < 0.001);

  const dbRow = await query('SELECT lat, lng, last_seen_at FROM users WHERE id=$1', [rider.id]);
  assert.ok(dbRow.rows[0].last_seen_at);
  assert.equal(Number(dbRow.rows[0].lat), 12.9716);
});

test('latitude/longitude aliases are accepted', async () => {
  const res = await h.api('POST', `/api/riders/${rider.id}/location`, {
    token: rider.token,
    body: { latitude: 13.01, longitude: 77.65 },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.lat, 13.01);
  assert.equal(res.body.lng, 77.65);
});

test('ownership and validation: other rider/customer/unauthed/invalid coords rejected', async () => {
  const asOther = await h.api('POST', `/api/riders/${rider.id}/location`, {
    token: otherRider.token, body: { lat: 1, lng: 2 },
  });
  assert.equal(asOther.status, 403);

  const asCustomer = await h.api('POST', `/api/riders/${rider.id}/location`, {
    token: customer.token, body: { lat: 1, lng: 2 },
  });
  assert.equal(asCustomer.status, 403);

  const noAuth = await h.api('POST', `/api/riders/${rider.id}/location`, { body: { lat: 1, lng: 2 } });
  assert.equal(noAuth.status, 401);

  const badCoords = await h.api('POST', `/api/riders/${rider.id}/location`, {
    token: rider.token, body: { lat: 999, lng: 2 },
  });
  assert.equal(badCoords.status, 400);
  assert.equal(badCoords.body.error.code, 'VALIDATION_ERROR');

  const missing = await h.api('POST', `/api/riders/${rider.id}/location`, {
    token: rider.token, body: {},
  });
  assert.equal(missing.status, 400);

  const unknown = await h.api('POST', '/api/riders/00000000-0000-0000-0000-000000000555/location', {
    token: admin.token, body: { lat: 1, lng: 2 },
  });
  assert.equal(unknown.status, 404);
});

test('silent for >60s means offline; fresh ping means online again', async () => {
  // Simulate 61 seconds of silence by ageing the stored last_seen stamp.
  const sixtyOneAgo = Math.floor(Date.now() / 1000) - 61;
  await redis.zadd(KEYS.ridersLastSeen, sixtyOneAgo, rider.id);

  let res = await h.api('GET', `/api/riders/${rider.id}/location`, { token: rider.token });
  assert.equal(res.status, 200);
  assert.equal(res.body.online, false);

  const fiftyNineAgo = Math.floor(Date.now() / 1000) - 59;
  await redis.zadd(KEYS.ridersLastSeen, fiftyNineAgo, rider.id);
  res = await h.api('GET', `/api/riders/${rider.id}/location`, { token: rider.token });
  assert.equal(res.body.online, true);

  // A fresh location ping flips them online again too.
  await redis.zadd(KEYS.ridersLastSeen, sixtyOneAgo, rider.id);
  const ping = await h.api('POST', `/api/riders/${rider.id}/location`, {
    token: rider.token, body: { lat: 12.9, lng: 77.6 },
  });
  assert.equal(ping.body.online, true);
  res = await h.api('GET', `/api/riders/${rider.id}/location`, { token: rider.token });
  assert.equal(res.body.online, true);
});
