'use strict';

const { query } = require('../../common/db');
const { ROLES, signToken, hashPassword, passwordMatches } = require('../../common/auth');
const { validation, unauthorized, conflict, forbidden } = require('../../common/errors');
const { isValidEmail, extractLatLng } = require('../../common/validate');

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    role: row.role,
    email: row.email,
    phone: row.phone || null,
    name: row.name || null,
    capacity: row.capacity,
    lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
    lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
    created_at: row.created_at,
  };
}

// Create a user row. Used by registration and by the eval actor factory
// (which passes a generated email and a random, unusable password).
async function createUser({ role, email, phone, password, passwordHash: givenHash, name, capacity, lat, lng, client }) {
  const run = client ? (t, p) => client.query(t, p) : query;
  let passwordHash = givenHash || null;
  if (!passwordHash && password) passwordHash = await hashPassword(password);
  const result = await run(
    `INSERT INTO users (role, email, phone, password_hash, name, capacity, lat, lng)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING *`,
    [
      role,
      email ? String(email).toLowerCase() : null,
      phone || null,
      passwordHash,
      name || null,
      capacity === undefined || capacity === null ? 2 : capacity,
      lat === undefined || lat === null ? null : lat,
      lng === undefined || lng === null ? null : lng,
    ]
  );
  return result.rows[0];
}

async function register(input) {
  const role = input.role || 'customer';
  if (!ROLES.includes(role)) {
    throw validation(`role must be one of: ${ROLES.join(', ')}`);
  }
  // Public sign-up must not hand out admin rights.
  if (role === 'admin' && process.env.ALLOW_ADMIN_SIGNUP !== 'true') {
    throw forbidden('Admin accounts cannot be self-registered');
  }
  const email = input.email ? String(input.email).trim().toLowerCase() : null;
  const phone = input.phone ? String(input.phone).trim() : null;
  if (!email && !phone) throw validation('email (or phone) is required');
  if (email && !isValidEmail(email)) throw validation('email must be a valid email address');

  const password = input.password;
  if (typeof password !== 'string' || password.length < 4) {
    throw validation('password is required and must be at least 4 characters');
  }
  let capacity = 2;
  if (input.capacity !== undefined && input.capacity !== null) {
    capacity = Number(input.capacity);
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 20) {
      throw validation('capacity must be an integer between 1 and 20');
    }
  }
  const coords = extractLatLng(input);

  if (email) {
    const existing = await query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows[0]) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
  }

  let user;
  try {
    user = await createUser({
      role, email, phone, password,
      name: input.name || null,
      capacity,
      lat: coords ? coords.lat : null,
      lng: coords ? coords.lng : null,
    });
  } catch (err) {
    if (err.code === '23505') throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
    throw err;
  }
  const token = signToken(user);
  return { ...publicUser(user), token, user: publicUser(user) };
}

async function login(input) {
  const email = input.email ? String(input.email).trim().toLowerCase() : null;
  const phone = input.phone ? String(input.phone).trim() : null;
  if (!email && !phone) throw validation('email (or phone) is required');
  if (typeof input.password !== 'string' || input.password === '') {
    throw validation('password is required');
  }
  const result = email
    ? await query('SELECT * FROM users WHERE email = $1', [email])
    : await query('SELECT * FROM users WHERE phone = $1 ORDER BY created_at DESC LIMIT 1', [phone]);
  const user = result.rows[0];
  // Same message either way so we do not reveal which emails exist.
  if (!user || !(await passwordMatches(input.password, user.password_hash))) {
    throw unauthorized('Invalid email or password');
  }
  const token = signToken(user);
  return { ...publicUser(user), token, user: publicUser(user) };
}

async function getUserById(id) {
  const result = await query('SELECT * FROM users WHERE id = $1', [id]);
  return result.rows[0] || null;
}

module.exports = { createUser, register, login, getUserById, publicUser };
