'use strict';

const express = require('express');
const service = require('./service');
const config = require('../../common/config');
const { notFound } = require('../../common/errors');
const { bodyOf } = require('../../common/validate');

const router = express.Router();

// Only exists when ENABLE_EVAL_HOOKS=true. When disabled this looks
// exactly like any other unknown route (404, standard error format).
router.post('/actors', async (req, res, next) => {
  if (!config.evalHooksEnabled) return next(notFound('Eval hooks are disabled'));
  try {
    const result = await service.createActors(bodyOf(req));
    res.status(201).json(result);
  } catch (err) { next(err); }
});

module.exports = router;
