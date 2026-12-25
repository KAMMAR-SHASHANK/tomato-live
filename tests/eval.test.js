'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./_helper');
const config = require('../src/common/config');
const { redis, KEYS } = require('../src/common/redis');

test.before(async () => { await h.startServer(); await h.resetDb(); });
test.after(async () => { await h.stopAll(); });

test('creates riders/restaurants/customers with tokens and capacity', async () => {
  const res = await h.api('POST', '/api/eval/actors', {
    body: { riders: 2, restaurants: 1, customers: 2, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.riders.length, 2);
  assert.equal(res.body.restaurants.length, 1);
  assert.equal(res.body.customers.length, 2);
  for (const rider of res.body.riders) {
    assert.ok(rider.id && rider.token);
    assert.equal(rider.capacity, 2);
  }
  // Tokens really authenticate with the right role.
  const me = await h.api('GET', '/api/auth/me', { token: res.body.restaurants[0].token });
  assert.equal(me.status, 200);
  assert.equal(me.body.role, 'restaurant');
  const riderMe = await h.api('GET', '/api/auth/me', { token: res.body.riders[0].token });
  assert.equal(riderMe.body.role, 'rider');

  // Riders are online in Redis GEO with a fresh last_seen.
  const pos = await redis.geopos(KEYS.ridersGeo, res.body.riders[0].id);
  assert.ok(pos && pos[0], 'rider present in GEO set');
  const seen = await redis.zscore(KEYS.ridersLastSeen, res.body.riders[0].id);
  assert.ok(Math.abs(Date.now() / 1000 - Number(seen)) < 60);
});

test('rider_capacity defaults to 2 and can be overridden', async () => {
  const dflt = await h.api('POST', '/api/eval/actors', { body: { riders: 1, restaurants: 0, customers: 0, near: { lat: 1, lng: 2 } } });
  assert.equal(dflt.body.riders[0].capacity, 2);
  const custom = await h.api('POST', '/api/eval/actors', { body: { riders: 1, rider_capacity: 5, near: { lat: 1, lng: 2 } } });
  assert.equal(custom.body.riders[0].capacity, 5);
});

test('disabled when ENABLE_EVAL_HOOKS is false -> 404 standard error', async () => {
  config.evalHooksEnabled = false;
  try {
    const res = await h.api('POST', '/api/eval/actors', { body: { riders: 1 } });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'NOT_FOUND');
  } finally {
    config.evalHooksEnabled = true;
  }
});

test('negative counts are a validation error', async () => {
  const res = await h.api('POST', '/api/eval/actors', { body: { riders: -1 } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'VALIDATION_ERROR');
});
