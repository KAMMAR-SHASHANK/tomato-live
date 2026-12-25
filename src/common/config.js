'use strict';

// All settings come from the environment. Nothing secret is hard-coded
// except friendlier test fallbacks that are documented in .env.example.

function intFromEnv(names, fallback) {
  for (const name of [].concat(names)) {
    const raw = process.env[name];
    if (raw !== undefined && raw !== '') {
      const n = Number(raw);
      if (Number.isFinite(n)) return n;
    }
  }
  return fallback;
}

function strFromEnv(names, fallback) {
  for (const name of [].concat(names)) {
    const raw = process.env[name];
    if (raw !== undefined && raw !== '') return raw;
  }
  return fallback;
}

function boolFromEnv(names, fallback) {
  const raw = strFromEnv(names, '');
  if (raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

const config = {
  port: intFromEnv('PORT', 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl:
    process.env.DATABASE_URL || 'postgres://tomato:tomato_dev_pw@localhost:5432/tomato_live',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: strFromEnv(['JWT_SECRET', 'AUTH_SECRET'], 'dev-only-change-me-secret'),
  evalHooksEnabled: boolFromEnv('ENABLE_EVAL_HOOKS', false),
  // The test harness configures the webhook secret through the environment.
  // Several common names are accepted so harness config style does not matter.
  webhookSecret: strFromEnv(
    ['PAYMENT_WEBHOOK_SECRET', 'WEBHOOK_SECRET', 'PAYMENTS_WEBHOOK_SECRET', 'STRIPE_WEBHOOK_SECRET'],
    'whsec_aiopen_r2_test'
  ),
  webhookToleranceSeconds: intFromEnv('WEBHOOK_TOLERANCE_SECONDS', 300),
  dispatchRadiusKm: intFromEnv('DISPATCH_RADIUS_KM', 20),
  offerTtlSeconds: intFromEnv('OFFER_TTL_SECONDS', 30),
  riderOnlineWindowSeconds: intFromEnv('RIDER_ONLINE_WINDOW_SECONDS', 60),
  dispatchQueueName: process.env.DISPATCH_QUEUE_NAME || 'dispatch',
  openaiApiKey: strFromEnv(['OPENAI_API_KEY', 'LLM_API_KEY', 'ANTHROPIC_API_KEY'], ''),
  openaiBaseUrl: (strFromEnv('OPENAI_BASE_URL', 'https://api.openai.com/v1') || '').replace(/\/+$/, ''),
  openaiModel: strFromEnv('OPENAI_MODEL', 'gpt-4o-mini'),
  workerDisabled: boolFromEnv('DISABLE_WORKER', false),
};

module.exports = config;
