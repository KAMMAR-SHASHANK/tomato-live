'use strict';

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const config = require('./config');
const { unauthorized, forbidden } = require('./errors');

const ROLES = ['customer', 'restaurant', 'rider', 'admin'];

function signToken(user) {
  return jwt.sign(
    { sub: user.id, id: user.id, role: user.role, email: user.email || null },
    config.jwtSecret,
    { expiresIn: '7d' }
  );
}

function verifyToken(token) {
  return jwt.verify(token, config.jwtSecret);
}

async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

async function passwordMatches(password, hash) {
  if (!hash) return false;
  return bcrypt.compare(password, hash);
}

// Accept "Authorization: Bearer <token>", also ?token= (handy for SSE clients
// that cannot set headers) and X-Auth-Token.
function tokenFromRequest(req) {
  const header = req.get('authorization') || '';
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  if (req.get('x-auth-token')) return req.get('x-auth-token');
  if (req.query && typeof req.query.token === 'string' && req.query.token) return req.query.token;
  return null;
}

function authRequired(req, res, next) {
  const token = tokenFromRequest(req);
  if (!token) return next(unauthorized('Missing bearer token'));
  try {
    const payload = verifyToken(token);
    req.user = { id: payload.sub || payload.id, role: payload.role, email: payload.email || null };
    if (!req.user.id || !ROLES.includes(req.user.role)) return next(unauthorized('Invalid token'));
    return next();
  } catch (err) {
    return next(unauthorized('Invalid or expired token'));
  }
}

// Usage: requireRole('admin'), requireRole('restaurant', 'admin')
function requireRole(...roles) {
  return function roleGuard(req, res, next) {
    if (!req.user) return next(unauthorized());
    if (!roles.includes(req.user.role)) {
      return next(forbidden(`Requires role: ${roles.join(' or ')}`));
    }
    return next();
  };
}

module.exports = { ROLES, signToken, verifyToken, hashPassword, passwordMatches, tokenFromRequest, authRequired, requireRole };
