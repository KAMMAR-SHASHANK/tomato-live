'use strict';

const { query, withTransaction } = require('../../common/db');
const { redis, KEYS } = require('../../common/redis');
const config = require('../../common/config');
const { apiError, validation, forbidden, notFound } = require('../../common/errors');
const { isUuid } = require('../../common/validate');
const { enqueueDispatch } = require('./queue');
const ridersService = require('../riders/service');

// ---------------------------------------------------------------------------
// Offer creation (worker side). Lock order everywhere is:
//   order row -> rider row -> offer row
// which keeps concurrent dispatch/accept transactions deadlock-free.
// ---------------------------------------------------------------------------

function validCoords(lat, lng) {
  const la = Number(lat);
  const lo = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return null;
  if (la < -90 || la > 90 || lo < -180 || lo > 180) return null;
  return { lat: la, lng: lo };
}

async function geoSearchCandidates(origin) {
  try {
    const res = await redis.geosearch(
      KEYS.ridersGeo,
      'FROMLONLAT', origin.lng, origin.lat, // note: Redis token has no second G
      'BYRADIUS', config.dispatchRadiusKm, 'km',
      'WITHCOORD', 'WITHDIST', 'ASC',
      'COUNT', 200
    );
    const rows = Array.isArray(res) ? res : [];
    return rows.map((row) => (Array.isArray(row) ? row[0] : row)).filter(Boolean);
  } catch (err) {
    console.error('GEOSEARCH failed:', err.message);
    return [];
  }
}

// Used only when neither restaurant nor order has coordinates: any online
// rider (most recently seen first) is a candidate.
async function fallbackOnlineCandidates() {
  const members = await redis.zrevrange(KEYS.ridersLastSeen, 0, 199);
  return members || [];
}

async function filterOnline(ids) {
  if (!ids.length) return [];
  const nowSec = Math.floor(Date.now() / 1000);
  const pipeline = redis.pipeline();
  for (const id of ids) pipeline.zscore(KEYS.ridersLastSeen, id);
  const results = await pipeline.exec();
  const online = [];
  for (let i = 0; i < ids.length; i += 1) {
    const entry = results[i];
    let score = entry && entry[1] !== undefined ? entry[1] : null;
    if (score === null || score === undefined) {
      const seen = await ridersService.lastSeenSeconds(ids[i]);
      score = seen;
    }
    if (ridersService.isOnlineAt(score, nowSec)) online.push(ids[i]);
  }
  return online;
}

async function activeCount(client, riderId) {
  const res = await client.query(
    `SELECT count(*)::int AS c FROM orders
     WHERE rider_id = $1 AND status IN ('READY','PICKED_UP')`,
    [riderId]
  );
  return res.rows[0].c;
}

async function pendingOfferCount(client, riderId) {
  const res = await client.query(
    `SELECT count(*)::int AS c FROM rider_offers
     WHERE rider_id = $1 AND status = 'pending' AND expires_at > now()`,
    [riderId]
  );
  return res.rows[0].c;
}

async function createOfferForOrder(orderId) {
  if (!isUuid(String(orderId))) return null;

  const headRes = await query(
    `SELECT o.*, r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o JOIN users r ON r.id = o.restaurant_id WHERE o.id = $1`,
    [orderId]
  );
  const head = headRes.rows[0];
  if (!head || head.status !== 'READY' || head.rider_id) return null;

  const origin = validCoords(head.restaurant_lat, head.restaurant_lng)
    || validCoords(head.delivery_lat, head.delivery_lng);
  const candidateIds = origin
    ? await geoSearchCandidates(origin)
    : await fallbackOnlineCandidates();
  if (!candidateIds.length) return null;

  const onlineIds = await filterOnline(candidateIds);
  if (!onlineIds.length) return null;

  // Cheap capacity pre-filter (one grouped query) so the transaction
  // below normally locks only the rider it is about to offer to,
  // instead of walking-and-locking every full rider on the list.
  // The in-transaction re-check remains the authoritative guard.
  const countsRes = await query(
    `SELECT u.id, u.role, u.capacity,
            (SELECT count(*)::int FROM orders o
              WHERE o.rider_id = u.id AND o.status IN ('READY','PICKED_UP')) AS active,
            (SELECT count(*)::int FROM rider_offers f
              WHERE f.rider_id = u.id AND f.status = 'pending' AND f.expires_at > now()) AS pending
     FROM users u WHERE u.id = ANY($1::uuid[])`,
    [onlineIds]
  );
  const capacityById = new Map(countsRes.rows.map((r) => [r.id, r]));
  const usableIds = onlineIds.filter((id) => {
    const row = capacityById.get(id);
    return row && row.role === 'rider' && (row.active + row.pending) < row.capacity;
  });
  if (!usableIds.length) return null;

  const ttlMs = config.offerTtlSeconds * 1000;

  return withTransaction(async (client) => {
    const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const order = orderRes.rows[0];
    if (!order || order.status !== 'READY' || order.rider_id) return null;

    // Clear stale pending offers, then respect a live one if it exists.
    await client.query(
      `UPDATE rider_offers SET status = 'expired', updated_at = now()
       WHERE order_id = $1 AND status = 'pending' AND expires_at <= now()`,
      [orderId]
    );
    const liveRes = await client.query(
      `SELECT * FROM rider_offers WHERE order_id = $1 AND status = 'pending' LIMIT 1`,
      [orderId]
    );
    if (liveRes.rows[0]) {
      const live = liveRes.rows[0];
      return { offer: live, delayMs: Math.max(0, new Date(live.expires_at).getTime() - Date.now()) };
    }

    // Riders who already let this order expire / declined it are skipped
    // while any other usable rider exists.
    const historyRes = await client.query(
      `SELECT DISTINCT rider_id FROM rider_offers
       WHERE order_id = $1 AND status IN ('expired','declined')`,
      [orderId]
    );
    const excluded = new Set(historyRes.rows.map((r) => r.rider_id));

    for (const pass of ['fresh', 'any']) {
      for (const riderId of usableIds) {
        if (pass === 'fresh' && excluded.has(riderId)) continue;

        const riderRes = await client.query(
          'SELECT * FROM users WHERE id = $1 FOR UPDATE', [riderId]
        );
        const rider = riderRes.rows[0];
        if (!rider || rider.role !== 'rider') continue;

        const active = await activeCount(client, riderId);
        const pending = await pendingOfferCount(client, riderId);
        if (active + pending >= rider.capacity) continue;

        const inserted = await client.query(
          `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
           VALUES ($1, $2, 'pending', now() + ($3::int * INTERVAL '1 millisecond'))
           RETURNING *`,
          [orderId, riderId, ttlMs]
        );
        return { offer: inserted.rows[0], delayMs: ttlMs };
      }
    }
    return null;
  });
}

async function expireOfferById(offerId) {
  if (!isUuid(String(offerId))) return { expired: false };
  const headRes = await query('SELECT * FROM rider_offers WHERE id = $1', [offerId]);
  const head = headRes.rows[0];
  if (!head) return { expired: false };
  if (head.status !== 'pending') return { expired: false, orderId: head.order_id };

  if (new Date(head.expires_at).getTime() > Date.now()) {
    return { expired: false, orderId: head.order_id, notYet: true, delayMs: new Date(head.expires_at).getTime() - Date.now() };
  }

  const outcome = await withTransaction(async (client) => {
    await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [head.order_id]);
    const updated = await client.query(
      `UPDATE rider_offers SET status = 'expired', responded_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'pending' AND expires_at <= now()
       RETURNING *`,
      [offerId]
    );
    return { expired: Boolean(updated.rows[0]), orderId: head.order_id };
  });
  return outcome;
}

async function findUnassignedReadyOrderIds(limit = 200) {
  const res = await query(
    `SELECT o.id FROM orders o
     WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM rider_offers f
         WHERE f.order_id = o.id AND f.status = 'pending' AND f.expires_at > now()
       )
     ORDER BY o.created_at ASC
     LIMIT $1`,
    [limit]
  );
  return res.rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------
// Rider-facing offer operations
// ---------------------------------------------------------------------------

function assertRiderSelf(user, riderId) {
  if (user.role !== 'rider') throw forbidden('Only riders can do this');
  if (user.id !== riderId) throw forbidden('Riders can only act on their own offers');
}

async function getOffersForRider(user, riderId) {
  assertRiderSelf(user, riderId);
  const rider = await ridersService.getRiderRow(riderId);
  if (!rider) throw notFound('Rider not found');

  // Lazy expiry for this rider's stale offers (the expire job also runs).
  await query(
    `UPDATE rider_offers SET status = 'expired', updated_at = now()
     WHERE rider_id = $1 AND status = 'pending' AND expires_at <= now()`,
    [riderId]
  );
  const res = await query(
    `SELECT * FROM rider_offers
     WHERE rider_id = $1 AND status = 'pending' AND expires_at > now()
     ORDER BY created_at ASC`,
    [riderId]
  );
  return {
    offers: res.rows.map((row) => ({
      offer_id: row.id,
      order_id: row.order_id,
      rider_id: row.rider_id,
      status: row.status,
      expires_at: row.expires_at,
      created_at: row.created_at,
    })),
  };
}

async function enqueueDispatchSafe(orderId) {
  try { await enqueueDispatch(orderId); } catch (err) {
    console.error('Could not enqueue dispatch for order', orderId, err.message);
  }
}

async function acceptOffer(user, riderId, offerId) {
  assertRiderSelf(user, riderId);
  if (!isUuid(String(offerId))) throw notFound('Offer not found');

  const headRes = await query('SELECT * FROM rider_offers WHERE id = $1', [offerId]);
  const head = headRes.rows[0];
  if (!head) throw notFound('Offer not found');
  if (head.rider_id !== user.id) throw forbidden('This offer is not yours');

  const outcome = await withTransaction(async (client) => {
    // Lock order first (same ordering as offer creation).
    const orderLockRes = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE', [head.order_id]
    );
    const order = orderLockRes.rows[0];
    if (!order) return { kind: 'order_missing' };

    const riderRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [user.id]);
    const rider = riderRes.rows[0];
    if (!rider) return { kind: 'rider_missing' };

    const offerLockRes = await client.query(
      'SELECT * FROM rider_offers WHERE id = $1 FOR UPDATE', [offerId]
    );
    const offer = offerLockRes.rows[0];
    if (!offer) return { kind: 'not_found' };
    if (offer.status === 'expired') return { kind: 'expired', offer, order };
    if (offer.status !== 'pending') return { kind: 'not_pending', offer, order };
    if (new Date(offer.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE rider_offers SET status = 'expired', responded_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'pending'`,
        [offerId]
      );
      return { kind: 'expired', offer, order };
    }

    const active = await activeCount(client, user.id);
    if (active >= rider.capacity) {
      // Pass this offer on so the order reaches the next rider quickly.
      await client.query(
        `UPDATE rider_offers SET status = 'expired', responded_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'pending'`,
        [offerId]
      );
      return { kind: 'capacity', offer, order };
    }

    const offerUpdated = await client.query(
      `UPDATE rider_offers SET status = 'accepted', responded_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'pending' AND expires_at > now()
       RETURNING *`,
      [offerId]
    );
    if (!offerUpdated.rows[0]) return { kind: 'expired', offer, order };

    // THE conditional update: exactly one rider can ever win an order.
    const orderUpdated = await client.query(
      `UPDATE orders SET rider_id = $1, updated_at = now()
       WHERE id = $2 AND status = 'READY' AND rider_id IS NULL
       RETURNING *`,
      [user.id, head.order_id]
    );
    if (!orderUpdated.rows[0]) {
      // Roll the whole transaction (incl. the offer update above) back.
      throw apiError(409, 'ORDER_ALREADY_ASSIGNED', 'This order has already been assigned to a rider');
    }
    return { kind: 'accepted', offer: offerUpdated.rows[0], order: orderUpdated.rows[0] };
  });

  if (outcome.kind === 'accepted') {
    const { publicOrder } = require('../orders/service');
    return { ...publicOrder(outcome.order), offer_id: outcome.offer.id, offer_status: 'accepted' };
  }
  if (outcome.kind === 'expired') {
    await enqueueDispatchSafe(head.order_id);
    throw apiError(409, 'OFFER_EXPIRED', 'This offer has expired');
  }
  if (outcome.kind === 'capacity') {
    await enqueueDispatchSafe(head.order_id);
    throw apiError(409, 'CAPACITY_EXCEEDED', 'Rider is at capacity');
  }
  if (outcome.kind === 'not_pending') {
    throw apiError(409, 'OFFER_NOT_PENDING', `Offer is ${outcome.offer.status}, not pending`);
  }
  if (outcome.kind === 'not_found' || outcome.kind === 'order_missing') throw notFound('Offer not found');
  throw apiError(409, 'CONFLICT', 'Could not accept this offer');
}

async function declineOffer(user, riderId, offerId) {
  assertRiderSelf(user, riderId);
  if (!isUuid(String(offerId))) throw notFound('Offer not found');
  const headRes = await query('SELECT * FROM rider_offers WHERE id = $1', [offerId]);
  const head = headRes.rows[0];
  if (!head) throw notFound('Offer not found');
  if (head.rider_id !== user.id) throw forbidden('This offer is not yours');
  if (head.status !== 'pending') {
    throw apiError(409, 'OFFER_NOT_PENDING', `Offer is ${head.status}, not pending`);
  }
  const updated = await query(
    `UPDATE rider_offers SET status = 'declined', responded_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'pending' AND expires_at > now()
     RETURNING *`,
    [offerId]
  );
  if (!updated.rows[0]) {
    await enqueueDispatchSafe(head.order_id);
    throw apiError(409, 'OFFER_EXPIRED', 'This offer has expired');
  }
  await enqueueDispatchSafe(head.order_id);
  return { offer_id: offerId, order_id: head.order_id, status: 'declined' };
}

module.exports = {
  createOfferForOrder,
  expireOfferById,
  findUnassignedReadyOrderIds,
  getOffersForRider,
  acceptOffer,
  declineOffer,
  enqueueDispatchSafe,
  activeCount,
};
