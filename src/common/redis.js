'use strict';

const Redis = require('ioredis');
const config = require('./config');

// Shared client for GEO / last-seen lookups and small reads.
const redis = new Redis(config.redisUrl, {
  maxRetriesPerRequest: 5,
  enableReadyCheck: true,
});
redis.on('error', (err) => console.error('Redis error:', err.message));

// BullMQ requires its own blocking connections with this setting.
function createRedisClient() {
  return new Redis(config.redisUrl, { maxRetriesPerRequest: null });
}

const KEYS = {
  ridersGeo: 'riders:geo',          // GEO set: member = rider id
  ridersLastSeen: 'riders:last_seen', // ZSET: member = rider id, score = unix seconds
};

async function closeRedis() {
  try { await redis.quit(); } catch (_) { /* ignore */ }
}

module.exports = { redis, createRedisClient, KEYS, closeRedis };
