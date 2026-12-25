'use strict';

// Shared test setup. Sets local-dev defaults BEFORE app modules load config,
// then gives each test file a real HTTP server on an ephemeral port backed
// by a real Postgres and a real Redis (no mocks, no in-memory fakes).

process.env.DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres@127.0.0.1:55432/tomato_live_test';
process.env.REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:56379';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.PAYMENT_WEBHOOK_SECRET =
  process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
process.env.ENABLE_EVAL_HOOKS = process.env.ENABLE_EVAL_HOOKS || 'true';
process.env.ALLOW_ADMIN_SIGNUP = 'true';
process.env.OFFER_TTL_SECONDS = process.env.OFFER_TTL_SECONDS || '3';

const createApp = require('../src/app');
const { migrate, query, closePool } = require('../src/common/db');
const { redis, closeRedis } = require('../src/common/redis');

let server = null;
let baseUrl = null;

async function startServer() {
  await migrate();
  if (server) return baseUrl;
  const app = createApp();
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return baseUrl;
}

async function resetDb() {
  await migrate();
  // A dispatch worker transaction can occasionally be the deadlock
  // partner of TRUNCATE; retrying a moment later always succeeds.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await query(`TRUNCATE users RESTART IDENTITY CASCADE`);
      break;
    } catch (err) {
      if (err.code !== '40P01' || attempt === 7) throw err;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
  if (redis.status === 'ready' || redis.status === 'connecting') {
    await redis.flushdb();
  }
}

let workerStarted = false;
async function startWorker() {
  await migrate();
  if (!workerStarted) {
    require('../src/modules/dispatch/worker').startDispatchWorker();
    workerStarted = true;
  }
}

async function stopAll() {
  if (server) await new Promise((resolve) => server.close(resolve));
  server = null;
  if (workerStarted) {
    try { await require('../src/modules/dispatch/worker').stopDispatchWorker(); } catch (_) { /* ignore */ }
    workerStarted = false;
  }
  // Orders becoming READY enqueue dispatch jobs even in files that do
  // not start a worker; always release that queue connection too.
  try { await require('../src/modules/dispatch/queue').closeQueue(); } catch (_) { /* ignore */ }
  await closeRedis();
  await closePool();
}

// fetch wrapper: returns {status, body (parsed JSON or text), headers, text}
async function api(method, pathName, { body, token, headers } = {}) {
  const finalHeaders = { ...(headers || {}) };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  let raw;
  if (body !== undefined) {
    finalHeaders['Content-Type'] = 'application/json';
    raw = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${pathName}`, { method, headers: finalHeaders, body: raw });
  const text = await res.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch (_) { /* keep text */ }
  return { status: res.status, body: parsed, headers: res.headers, text };
}

let counter = 0;
function uniqueEmail(prefix) {
  counter += 1;
  return `${prefix}.${Date.now()}.${counter}@example.com`;
}

async function registerUser(role, extra = {}) {
  const email = uniqueEmail(role);
  const res = await api('POST', '/api/auth/register', {
    body: { email, password: 'password123', role, name: `${role} ${counter}`, ...extra },
  });
  if (res.status !== 201) throw new Error(`register ${role} failed: ${res.status} ${res.text}`);
  return res.body; // {id, token, role, email, ...}
}

module.exports = { startServer, startWorker, resetDb, stopAll, api, registerUser, uniqueEmail, getBaseUrl: () => baseUrl };
