'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./_helper');

test.before(async () => { await h.startServer(); await h.resetDb(); });
test.after(async () => { await h.stopAll(); });

test('register returns 201 with id, token and role; login works', async () => {
  const email = h.uniqueEmail('customer');
  const reg = await h.api('POST', '/api/auth/register', {
    body: { email, password: 'password123', role: 'customer', name: 'Asha' },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.role, 'customer');
  assert.ok(reg.body.id);
  assert.ok(reg.body.token);

  const login = await h.api('POST', '/api/auth/login', { body: { email, password: 'password123' } });
  assert.equal(login.status, 200);
  assert.equal(login.body.id, reg.body.id);
  assert.ok(login.body.token);

  const me = await h.api('GET', '/api/auth/me', { token: login.body.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.email, email);
});

test('rider registration stores capacity', async () => {
  const rider = await h.registerUser('rider', { capacity: 3, lat: 12.97, lng: 77.59 });
  assert.equal(rider.capacity, 3);
  assert.equal(rider.lat, 12.97);
});

test('validation and duplicate errors use the one error format', async () => {
  const bad = await h.api('POST', '/api/auth/register', { body: { email: 'not-an-email', password: 'x' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
  assert.equal(typeof bad.body.error.message, 'string');

  const badRole = await h.api('POST', '/api/auth/register', {
    body: { email: h.uniqueEmail('x'), password: 'password123', role: 'superuser' },
  });
  assert.equal(badRole.status, 400);
  assert.equal(badRole.body.error.code, 'VALIDATION_ERROR');

  const email = h.uniqueEmail('dup');
  await h.api('POST', '/api/auth/register', { body: { email, password: 'password123', role: 'customer' } });
  const dup = await h.api('POST', '/api/auth/register', { body: { email, password: 'password123', role: 'customer' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'EMAIL_TAKEN');
});

test('wrong password -> 401 in error format; no token -> 401; unknown route -> 404 same format', async () => {
  const user = await h.registerUser('customer');
  const wrong = await h.api('POST', '/api/auth/login', { body: { email: user.email, password: 'wrong-password' } });
  assert.equal(wrong.status, 401);
  assert.deepEqual(Object.keys(wrong.body), ['error']);
  assert.ok(wrong.body.error.code && wrong.body.error.message);

  const noToken = await h.api('GET', '/api/auth/me');
  assert.equal(noToken.status, 401);
  assert.equal(noToken.body.error.code, 'UNAUTHORIZED');

  const missing = await h.api('GET', '/api/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'NOT_FOUND');
});

test('health endpoint', async () => {
  const res = await h.api('GET', '/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
});
