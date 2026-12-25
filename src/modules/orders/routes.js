'use strict';

const express = require('express');
const service = require('./service');
const { authRequired } = require('../../common/auth');
const { bodyOf } = require('../../common/validate');

const router = express.Router();

// POST /api/orders — header Idempotency-Key makes parallel retries safe:
// every retry returns the same single order (201) instead of duplicates.
router.post('/', authRequired, async (req, res, next) => {
  try {
    const key = req.get('Idempotency-Key') || bodyOf(req).idempotency_key || null;
    const { order, created } = await service.createOrder(req.user, bodyOf(req), key);
    res.set('Idempotent-Replay', created ? 'false' : 'true');
    res.status(201).json(order);
  } catch (err) { next(err); }
});

router.get('/', authRequired, async (req, res, next) => {
  try {
    const orders = await service.listOrdersForUser(req.user, { status: req.query.status });
    res.json({ orders });
  } catch (err) { next(err); }
});

// POST /api/orders/:id/status {"status":"ACCEPTED"} — single legal steps
// only (PLACED>ACCEPTED>READY>PICKED_UP>DELIVERED) or a documented cancel.
router.post('/:id/status', authRequired, async (req, res, next) => {
  try {
    const body = bodyOf(req);
    const target = body.status || body.to || body.new_status || body.target || body.state;
    const order = await service.changeStatus(req.user, req.params.id, target, body);
    res.json(order);
  } catch (err) { next(err); }
});

// GET /api/orders/:id/track — SSE stream of {status, rider_location, eta_seconds,...}.
// Auth: same ownership as GET /:id. Bearer header or ?token= both work.
router.get('/:id/track', authRequired, async (req, res, next) => {
  let order;
  try {
    order = await service.getOrderForUser(req.user, req.params.id);
  } catch (err) { return next(err); }

  const track = require('./track');
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (res.flushHeaders) res.flushHeaders();

  let closed = false;
  const emit = async () => {
    if (closed) return;
    try {
      const fresh = await service.getOrderById(order.id);
      if (!fresh) { closed = true; res.end(); return; }
      track.sendSnapshot(res, await track.buildSnapshot(fresh));
    } catch (err) {
      console.error('Track stream error:', err.message);
    }
  };

  await emit();
  const timer = setInterval(emit, 1000);
  const cleanup = () => { closed = true; clearInterval(timer); };
  req.on('close', cleanup);
  res.on('close', cleanup);
});

router.get('/:id', authRequired, async (req, res, next) => {
  try {
    const order = await service.getOrderForUser(req.user, req.params.id);
    res.json(service.publicOrder(order));
  } catch (err) { next(err); }
});

module.exports = router;
