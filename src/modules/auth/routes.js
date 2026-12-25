'use strict';

const express = require('express');
const service = require('./service');
const { authRequired } = require('../../common/auth');
const { bodyOf } = require('../../common/validate');

const router = express.Router();

router.post('/register', async (req, res, next) => {
  try {
    const result = await service.register(bodyOf(req));
    res.status(201).json(result);
  } catch (err) { next(err); }
});

router.post('/login', async (req, res, next) => {
  try {
    const result = await service.login(bodyOf(req));
    res.status(200).json(result);
  } catch (err) { next(err); }
});

router.get('/me', authRequired, async (req, res, next) => {
  try {
    const user = await service.getUserById(req.user.id);
    res.json(service.publicUser(user));
  } catch (err) { next(err); }
});

module.exports = router;
