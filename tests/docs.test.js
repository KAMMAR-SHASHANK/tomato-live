'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./_helper');

test.before(async () => { await h.startServer(); await h.resetDb(); });
test.after(async () => { await h.stopAll(); });

test('/openapi.json is a valid OpenAPI 3 document covering the API', async () => {
  const res = await h.api('GET', '/openapi.json');
  assert.equal(res.status, 200);
  assert.ok(String(res.body.openapi).startsWith('3.'));
  assert.equal(res.body.info.title, 'Tomato Live API');
  assert.ok(res.body.components.securitySchemes.bearerAuth);

  const requiredPaths = [
    '/api/auth/register',
    '/api/auth/login',
    '/api/eval/actors',
    '/api/orders',
    '/api/orders/{id}',
    '/api/orders/{id}/status',
    '/api/orders/{id}/track',
    '/api/payments/webhook',
    '/api/riders/{id}/location',
    '/api/riders/{id}/offers',
    '/api/riders/{id}/offers/{offerId}/accept',
    '/api/support/ask',
    '/api/admin/delays',
  ];
  for (const p of requiredPaths) {
    assert.ok(res.body.paths[p], `missing path ${p}`);
  }
  // The status machine and cancellation rules are documented in the spec.
  assert.ok(res.body.info.description.includes('PLACED'));
  assert.ok(res.body.info.description.toLowerCase().includes('cancel'));
});

test('/docs serves the Swagger UI', async () => {
  const res = await fetch(`${h.getBaseUrl()}/docs`, { redirect: 'follow' });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(/swagger/i.test(text), 'docs page should be Swagger UI');

  const withSlash = await fetch(`${h.getBaseUrl()}/docs/`, { redirect: 'follow' });
  assert.equal(withSlash.status, 200);
  assert.ok(/swagger/i.test(await withSlash.text()));
});

test('/docs/openapi.json also returns the spec', async () => {
  const res = await h.api('GET', '/docs/openapi.json');
  assert.equal(res.status, 200);
  assert.equal(res.body.info.title, 'Tomato Live API');
});
