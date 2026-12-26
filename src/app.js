'use strict';

const express = require('express');
const cors = require('cors');
const swaggerUi = require('swagger-ui-express');
const openapiSpec = require('./openapi');
const { errorHandler, notFoundHandler } = require('./common/errors');

function createApp() {
  const app = express();
  app.disable('x-powered-by');

  // The raw JSON body is kept on req.rawBody. Payment webhooks verify an
  // HMAC over the EXACT bytes received, so re-serialised JSON is not enough.
  app.use(express.json({
    limit: '2mb',
    verify: (req, res, buf) => { req.rawBody = buf; },
  }));
  app.use(express.urlencoded({ extended: true }));
  // Webhook senders that post text/plain still need their exact bytes kept.
  app.use(express.text({
    type: ['text/plain', 'text/*'],
    limit: '2mb',
    verify: (req, res, buf) => { if (!req.rawBody) req.rawBody = buf; },
  }));
  app.use(cors());

  app.get('/health', (req, res) => res.json({ ok: true }));
  app.get('/api/health', (req, res) => res.json({ ok: true }));

  // Root landing page. The API lives under /api; this only exists so a
  // human opening the deployed URL in a browser sees where things are
  // instead of a 404 in JSON. No external assets, no auth, no state.
  app.get('/', (req, res) => {
    const base = `${req.protocol}://${req.get('host')}`;
    const sample = [
      '# 1. throwaway customer, restaurant and riders (eval hook is enabled here)',
      `curl -s -X POST ${base}/api/eval/actors -H 'Content-Type: application/json' \\`,
      `  -d '{"riders":2,"restaurants":1,"customers":1}'`,
      '',
      '# 2. place an order as the customer token from step 1, then pay it with',
      '#    a signed webhook (see README: X-Signature: t=<unix>,v1=<hex HMAC>)',
      `curl -s -X POST ${base}/api/orders -H "Authorization: Bearer $CUSTOMER_TOKEN" \\`,
      `  -H 'Content-Type: application/json' \\`,
      `  -d '{"restaurant_id":"...","items":[{"name":"Dosa","price":120,"qty":2}]}'`,
      '',
      '# 3. ask the tool-calling support assistant about that order',
      `curl -s -X POST ${base}/api/support/ask -H "Authorization: Bearer $CUSTOMER_TOKEN" \\`,
      `  -H 'Content-Type: application/json' -d '{"question":"where is my order?"}'`,
    ].join('\n');
    res.type('html').send([
      '<!doctype html><html lang="en"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      '<title>Tomato Live API</title></head>',
      '<body style="margin:0;background:#14161a;color:#e8eaed;font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif">',
      '<main style="max-width:780px;margin:0 auto;padding:56px 24px">',
      '<h1 style="margin:0 0 8px;font-size:34px">Tomato Live</h1>',
      '<p style="margin:0 0 28px;color:#a7b0bd">Food-dispatch backend: customers order, restaurants accept after a signed payment webhook, ',
      'riders are matched by Redis GEO and deliver, and customers track the delivery live over SSE.</p>',
      '<p style="margin:0 0 28px"><a href="/docs/" style="display:inline-block;background:#e23744;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:600">Open the API docs</a>',
      '&nbsp; <a href="/health" style="color:#8ab4f8">/health</a>',
      '&nbsp; <a href="/openapi.json" style="color:#8ab4f8">/openapi.json</a></p>',
      '<h2 style="font-size:18px;margin:32px 0 12px">Try the whole flow in three calls</h2>',
      '<pre style="background:#1d2026;border:1px solid #2b3038;border-radius:8px;padding:16px;overflow:auto;font-size:13px;color:#c9d1d9">',
      sample.replace(/&/g, '&amp;').replace(/</g, '&lt;'),
      '</pre>',
      '<p style="margin:24px 0 0;color:#7d8694;font-size:14px">Every error uses one shape: ',
      '<code>{"error":{"code":"...","message":"..."}}</code>. Payment webhooks require ',
      '<code>X-Signature: t=&lt;unix&gt;,v1=&lt;hex HMAC-SHA256&gt;</code>.</p>',
      '</main></body></html>',
    ].join(''));
  });

  // OpenAPI: raw spec JSON + Swagger UI at /docs.
  const sendSpec = (req, res) => res.json(openapiSpec);
  app.get('/openapi.json', sendSpec);
  app.get('/docs/openapi.json', sendSpec);
  // (swagger-ui-express itself redirects /docs -> /docs/ and serves the UI)
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapiSpec, { customSiteTitle: 'Tomato Live API docs' }));

  app.use('/api/auth', require('./modules/auth/routes'));
  app.use('/api/eval', require('./modules/eval/routes'));
  app.use('/api/orders', require('./modules/orders/routes'));
  app.use('/api/payments', require('./modules/payments/routes'));
  app.use('/api/riders', require('./modules/riders/routes'));
  app.use('/api/support', require('./modules/support/routes'));
  app.use('/api/admin', require('./modules/admin/routes'));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

module.exports = createApp;
module.exports.createApp = createApp;
