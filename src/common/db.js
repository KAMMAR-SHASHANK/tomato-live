'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('./config');

// Supabase's free Session pooler caps a project at 15 clients
// (Supavisor `pool_size: 15`) and answers (EMAXCONNSESSION) on the 16th
// concurrent connection. A pool of 20 can therefore 500 under a burst,
// so stay below the pooler ceiling: 10 leaves room for migrations, the
// worker, and a second connection from psql while the app is running.
const pool = new Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.DB_POOL_MAX || 10),
});

pool.on('error', (err) => console.error('Unexpected idle Postgres client error:', err.message));

async function query(text, params) {
  return pool.query(text, params);
}

// Run fn(client) inside ONE transaction. Commit on success, roll back on throw.
// Dispatch accept uses this so two riders can never both win the same order.
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already rolled back */ }
    throw err;
  } finally {
    client.release();
  }
}

// Apply src/db/schema.sql. Every statement is written to be idempotent
// (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS) so booting is always safe.
let migratePromise = null;
function migrate() {
  if (!migratePromise) {
    const schemaPath = path.join(__dirname, '..', 'db', 'schema.sql');
    const sql = fs.readFileSync(schemaPath, 'utf8');
    migratePromise = pool.query(sql).then(() => undefined);
  }
  return migratePromise;
}

async function closePool() {
  await pool.end();
}

module.exports = { pool, query, withTransaction, migrate, closePool };
