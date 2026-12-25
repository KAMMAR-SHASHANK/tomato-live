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
