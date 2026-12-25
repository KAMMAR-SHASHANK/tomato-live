'use strict';

const { query } = require('../../common/db');
const ridersService = require('../riders/service');
const { publicOrder } = require('./service');

// GET /api/orders/:id/track — Server-Sent Events.
//
// The stream emits a JSON snapshot about once a second (and immediately
// on connect): order status, the assigned rider's live location from
// Redis GEO, and an ETA that is recomputed from real coordinates on
// every snapshot, so it moves as the rider moves.

const SPEED_KMH = 25;
const STATUS_BASE_ETA_SECONDS = {
  PLACED: 1200, ACCEPTED: 900, READY: 600, PICKED_UP: 300, DELIVERED: 0, CANCELLED: null,
};

function haversineKm(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

function coordsOf(lat, lng) {
  if (lat === null || lat === undefined || lng === null || lng === undefined) return null;
  const la = Number(lat);
  const lo = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return null;
  return { lat: la, lng: lo };
}

function computeEtaSeconds({ order, riderLocation, restaurantCoords }) {
  if (order.status === 'DELIVERED') return 0;
  if (order.status === 'CANCELLED') return null;

  const dropCoords = coordsOf(order.delivery_lat, order.delivery_lng);
  let distanceKm = null;

  if (order.status === 'PICKED_UP' || order.status === 'DELIVERED') {
    // Rider is carrying the food: rider -> drop-off.
    if (riderLocation && dropCoords) distanceKm = haversineKm(riderLocation, dropCoords);
    else if (restaurantCoords && dropCoords) distanceKm = haversineKm(restaurantCoords, dropCoords);
  } else {
    // Not picked up yet: rider -> restaurant (collection), then
    // restaurant -> drop-off, for whichever legs we have coordinates for.
    let legs = 0;
    let total = 0;
    if (riderLocation && restaurantCoords) { total += haversineKm(riderLocation, restaurantCoords); legs += 1; }
    if (restaurantCoords && dropCoords) { total += haversineKm(restaurantCoords, dropCoords); legs += 1; }
    if (order.rider_id && legs > 0) distanceKm = total;
    else if (!order.rider_id && restaurantCoords && dropCoords) distanceKm = total;
  }

  if (distanceKm !== null && Number.isFinite(distanceKm)) {
    const seconds = Math.round((distanceKm / SPEED_KMH) * 3600);
    // A small buffer for handover at the door.
    return order.status === 'PICKED_UP' ? seconds + 60 : seconds;
  }
  return STATUS_BASE_ETA_SECONDS[order.status] ?? null;
}

async function buildSnapshot(order) {
  let riderLocation = null;
  let riderOnline = null;
  if (order.rider_id) {
    try {
      const loc = await ridersService.getRiderLocation(order.rider_id);
      if (loc.lat !== null && loc.lat !== undefined) {
        riderLocation = { lat: loc.lat, lng: loc.lng };
      }
      riderOnline = loc.online;
    } catch (_) { /* rider row gone: location stays null */ }
  }

  let restaurantCoords = null;
  const restRes = await query('SELECT lat, lng FROM users WHERE id = $1', [order.restaurant_id]);
  if (restRes.rows[0]) restaurantCoords = coordsOf(restRes.rows[0].lat, restRes.rows[0].lng);

  const etaSeconds = computeEtaSeconds({ order, riderLocation, restaurantCoords });
  return {
    ...publicOrder(order),
    order_id: order.id,
    rider_location: riderLocation,
    location: riderLocation,
    rider_online: riderOnline,
    restaurant_location: restaurantCoords,
    delivery_location: coordsOf(order.delivery_lat, order.delivery_lng),
    eta_seconds: etaSeconds,
    eta_minutes: etaSeconds === null ? null : Math.ceil(etaSeconds / 60),
    updated_at: order.updated_at,
    timestamp: new Date().toISOString(),
  };
}

function sendSnapshot(res, snapshot) {
  res.write(`event: track\ndata: ${JSON.stringify(snapshot)}\n\n`);
}

module.exports = { buildSnapshot, computeEtaSeconds, haversineKm, sendSnapshot };
