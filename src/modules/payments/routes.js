'use strict';

const express = require('express');
const service = require('./service');

const router = express.Router();

// No JWT here: the HMAC signature over the raw body is the credential.
// req.rawBody was captured by the JSON parser (see src/app.js); the
// fallback covers text/plain senders and already-parsed bodies.
router.post('/webhook', async (req, res, next) => {
  try {
    let rawBody = '';
    if (req.rawBody) rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : String(req.rawBody);
    else if (typeof req.body === 'string') rawBody = req.body;
    else if (req.body && Object.keys(req.body).length > 0) rawBody = JSON.stringify(req.body);

    const result = await service.handleWebhook(rawBody, req.get('X-Signature'));
    res.json(result);
  } catch (err) { next(err); }
});

module.exports = router;
