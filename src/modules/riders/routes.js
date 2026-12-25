'use strict';

const express = require('express');
const service = require('./service');
const { authRequired } = require('../../common/auth');
const { forbidden } = require('../../common/errors');
const { bodyOf } = require('../../common/validate');

const router = express.Router();

// POST /api/riders/:id/location {"lat":12.97,"lng":77.59}
// A rider silent for 60s counts as offline (see service.isOnlineAt).
router.post('/:id/location', authRequired, async (req, res, next) => {
  try {
    const result = await service.updateLocation(req.user, req.params.id, bodyOf(req));
    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/riders/:id/offers -> {"offers":[{"offer_id","order_id"}, ...]}
router.get('/:id/offers', authRequired, async (req, res, next) => {
  try {
    const dispatch = require('../dispatch/service');
    const result = await dispatch.getOffersForRider(req.user, req.params.id);
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/riders/:id/offers/:offerId/accept — one transaction, at most
// one winning rider per order, never over capacity (see dispatch/service).
router.post('/:id/offers/:offerId/accept', authRequired, async (req, res, next) => {
  try {
    const dispatch = require('../dispatch/service');
    const result = await dispatch.acceptOffer(req.user, req.params.id, req.params.offerId);
    res.json(result);
  } catch (err) { next(err); }
});

router.post('/:id/offers/:offerId/decline', authRequired, async (req, res, next) => {
  try {
    const dispatch = require('../dispatch/service');
    const result = await dispatch.declineOffer(req.user, req.params.id, req.params.offerId);
    res.json(result);
  } catch (err) { next(err); }
});

router.get('/:id/location', authRequired, async (req, res, next) => {
  try {
    if (req.user.role !== 'admin' && req.user.id !== req.params.id) {
      return next(forbidden('You can only view your own location'));
    }
    const result = await service.getRiderLocation(req.params.id);
    res.json(result);
  } catch (err) { next(err); }
});

module.exports = router;
