'use strict';

const { query } = require('../../common/db');
const { redis, KEYS } = require('../../common/redis');
const config = require('../../common/config');
const { validation, forbidden, notFound } = require('../../common/errors');
const { requireLatLng, isUuid } = require('../../common/validate');

async function getRiderRow(id) {
  if (!isUuid(String(id))) return null;
  const res = await query('SELECT * FROM users WHERE id = $1', [id]);
  const row = res.rows[0];
  if (!row || row.role !== 'rider') return null;
  return row;
}

async function lastSeenSeconds(riderId) {
  const score = await redis.zscore(KEYS.ridersLastSeen, riderId);
  if (score !== null && score !== undefined) return Number(score);
  const rider = await getRiderRow(riderId);
  if (rider && rider.last_seen_at) return Math.floor(new Date(rider.last_seen_at).getTime() / 1000);
  return null;
}

// Online = heard from within the window (default 60s). Computed on read,
// so a rider who goes silent simply stops being online — no sweeper.
function isOnlineAt(lastSeenSec, nowSec = Math.floor(Date.now() / 1000)) {
  if (lastSeenSec === null || lastSeenSec === undefined) return false;
  return nowSec - Number(lastSeenSec) <= config.riderOnlineWindowSeconds;
}

async function updateLocation(user, riderIdParam, body) {
  const riderId = riderIdParam || (body && (body.rider_id || body.riderId)) || user.id;
  if (user.role !== 'admin') {
    if (user.role !== 'rider') throw forbidden('Only riders can update their location');
    if (user.id !== riderId) throw forbidden('Riders can only update their own location');
  }
  if (!isUuid(String(riderId))) throw validation('rider id must be a valid id');

  const { lat, lng } = requireLatLng(body, 'lat/lng');

  const rider = await getRiderRow(riderId);
  if (!rider) throw notFound('Rider not found');

  const nowSec = Math.floor(Date.now() / 1000);
  const pipeline = redis.pipeline();
  pipeline.geoadd(KEYS.ridersGeo, lng, lat, riderId); // GEO stores longitude first
  pipeline.zadd(KEYS.ridersLastSeen, nowSec, riderId);
  await pipeline.exec();

  const updated = await query(
    `UPDATE users SET lat = $1, lng = $2, last_seen_at = now(), updated_at = now()
     WHERE id = $3 RETURNING lat, lng, last_seen_at`,
    [lat, lng, riderId]
  );
  const row = updated.rows[0];
  return {
    id: riderId,
    rider_id: riderId,
    lat: Number(row.lat),
    lng: Number(row.lng),
    online: true,
    last_seen_at: row.last_seen_at,
  };
}

async function getRiderLocation(riderId) {
  const rider = await getRiderRow(riderId);
  if (!rider) throw notFound('Rider not found');
  const pos = await redis.geopos(KEYS.ridersGeo, riderId);
  const lastSeen = await lastSeenSeconds(riderId);
  let lat = null;
  let lng = null;
  if (pos && pos[0]) {
    lng = Number(pos[0][0]);
    lat = Number(pos[0][1]);
  } else if (rider.lat !== null && rider.lat !== undefined) {
    lat = Number(rider.lat);
    lng = Number(rider.lng);
  }
  return {
    id: riderId,
    rider_id: riderId,
    lat,
    lng,
    online: isOnlineAt(lastSeen),
    last_seen_at: lastSeen ? new Date(lastSeen * 1000).toISOString() : null,
    capacity: rider.capacity,
  };
}

module.exports = { updateLocation, getRiderLocation, getRiderRow, lastSeenSeconds, isOnlineAt };
