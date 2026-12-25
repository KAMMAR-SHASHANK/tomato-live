'use strict';

const express = require('express');
const supportService = require('../support/service');
const { authRequired, requireRole } = require('../../common/auth');

const router = express.Router();

// GET /api/admin/delays — ops view: every stuck order with its delay
// classification reason (AWAITING_PAYMENT, PREPARATION_DELAY, ...).
router.get('/delays', authRequired, requireRole('admin'), async (req, res, next) => {
  try {
    const delays = await supportService.listDelayedOrders();
    res.json({ delays, count: delays.length });
  } catch (err) { next(err); }
});

module.exports = router;
