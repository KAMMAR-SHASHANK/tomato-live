'use strict';

const crypto = require('crypto');
const { withTransaction } = require('../../common/db');
const { redis, KEYS } = require('../../common/redis');
const { signToken, hashPassword } = require('../../common/auth');
const authService = require('../auth/service');
const { validation } = require('../../common/errors');
const { extractLatLng } = require('../../common/validate');

function pickCount(body, names) {
  for (const name of names) {
    if (body[name] !== undefined && body[name] !== null) {
      const n = Number(body[name]);
      if (!Number.isInteger(n) || n < 0 || n > 5000) {
        throw validation(`${names[0]} must be an integer between 0 and 5000`);
      }
      return n;
    }
  }
  return 0;
}

// Small deterministic spread around the centre point so 100 riders are
// distinct in Redis GEO but all still "near" (within ~1 km).
function offsetFor(index) {
  const col = (index % 20) - 10;
  const row = (Math.floor(index / 20) % 20) - 10;
  return { dLat: row * 0.0005, dLng: col * 0.0005 };
}

async function createActors(input) {
  const body = input && typeof input === 'object' ? input : {};
  const riderCount = pickCount(body, ['riders', 'rider_count', 'riderCount', 'num_riders']);
  const restaurantCount = pickCount(body, ['restaurants', 'restaurant_count', 'restaurantCount', 'num_restaurants']);
  const customerCount = pickCount(body, ['customers', 'customer_count', 'customerCount', 'num_customers']);

  const capacityRaw = body.rider_capacity !== undefined ? body.rider_capacity
    : body.riderCapacity !== undefined ? body.riderCapacity
    : body.capacity;
  let riderCapacity = 2;
  if (capacityRaw !== undefined && capacityRaw !== null) {
    riderCapacity = Number(capacityRaw);
    if (!Number.isInteger(riderCapacity) || riderCapacity < 1 || riderCapacity > 100) {
      throw validation('rider_capacity must be a positive integer');
    }
  }

  const near = extractLatLng(body.near) || extractLatLng(body.center) || extractLatLng(body.location)
    || extractLatLng(body) || { lat: 12.9716, lng: 77.5946 };

  // One shared random password hash for all factory users: they receive a
  // signed token directly and never log in with a password. Hashing once
  // keeps creating 100+ actors fast.
  const passwordHash = await hashPassword(crypto.randomBytes(24).toString('hex'));

  const created = await withTransaction(async (client) => {
    const out = { riders: [], restaurants: [], customers: [] };

    for (let i = 0; i < riderCount; i += 1) {
      const off = offsetFor(i);
      const lat = near.lat + off.dLat;
      const lng = near.lng + off.dLng;
      const user = await authService.createUser({
        role: 'rider',
        email: `eval-rider-${crypto.randomUUID()}@eval.local`,
        passwordHash,
        name: `Eval Rider ${i + 1}`,
        capacity: riderCapacity,
        lat, lng, client,
      });
      out.riders.push({ id: user.id, token: signToken(user), capacity: user.capacity, lat, lng });
    }

    for (let i = 0; i < restaurantCount; i += 1) {
      const user = await authService.createUser({
        role: 'restaurant',
        email: `eval-restaurant-${crypto.randomUUID()}@eval.local`,
        passwordHash,
        name: `Eval Restaurant ${i + 1}`,
        lat: near.lat, lng: near.lng, client,
      });
      out.restaurants.push({ id: user.id, token: signToken(user), lat: near.lat, lng: near.lng });
    }

    for (let i = 0; i < customerCount; i += 1) {
      const user = await authService.createUser({
        role: 'customer',
        email: `eval-customer-${crypto.randomUUID()}@eval.local`,
        passwordHash,
        name: `Eval Customer ${i + 1}`,
        lat: near.lat, lng: near.lng, client,
      });
      out.customers.push({ id: user.id, token: signToken(user) });
    }
    return out;
  });

  // Riders start ONLINE at their factory location so dispatch can offer
  // them work immediately; location pings later keep last_seen fresh.
  if (created.riders.length > 0) {
    const nowSec = Math.floor(Date.now() / 1000);
    const pipeline = redis.pipeline();
    for (const rider of created.riders) {
      pipeline.geoadd(KEYS.ridersGeo, rider.lng, rider.lat, rider.id);
      pipeline.zadd(KEYS.ridersLastSeen, nowSec, rider.id);
    }
    await pipeline.exec();
  }

  // Response shape is exactly the documented one; extra lat/lng fields on
  // riders/restaurants are harmless extras for debugging harnesses.
  return created;
}

module.exports = { createActors };
