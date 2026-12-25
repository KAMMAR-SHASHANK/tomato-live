'use strict';

const express = require('express');
const service = require('./service');
const { authRequired } = require('../../common/auth');
const { bodyOf } = require('../../common/validate');

const router = express.Router();

// POST /api/support/ask {"question":"where is my order?","order_id":"..."?}
// The LLM (if configured) must use tools that read the caller's real
// orders; see modules/support/service.js. Without a key the same tools
// still produce a grounded answer. Never invents a status.
router.post('/ask', authRequired, async (req, res, next) => {
  try {
    const result = await service.askSupport(req.user, bodyOf(req));
    res.json(result);
  } catch (err) { next(err); }
});

module.exports = router;
