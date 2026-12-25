'use strict';

const { validation } = require('./errors');

// Small, boring validators. They throw ApiError(400 VALIDATION_ERROR)
// so every route answers with the one error format.

function bodyOf(req) {
  return req.body && typeof req.body === 'object' ? req.body : {};
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw validation(`${field} is required and must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw validation('Value must be a string');
  return value.trim();
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function requireEmail(value) {
  const email = requireString(value, 'email');
  if (!isValidEmail(email)) throw validation('email must be a valid email address');
  return email.toLowerCase();
}

// Latitude/longitude may arrive under several common names.
function latFrom(obj) {
  if (!obj || typeof obj !== 'object') return undefined;
  const v = obj.lat !== undefined ? obj.lat : obj.latitude !== undefined ? obj.latitude : obj.latDeg;
  return v === undefined ? undefined : Number(v);
}
function lngFrom(obj) {
  if (!obj || typeof obj !== 'object') return undefined;
  const v = obj.lng !== undefined ? obj.lng
    : obj.lon !== undefined ? obj.lon
    : obj.longitude !== undefined ? obj.longitude
    : obj.lngDeg;
  return v === undefined ? undefined : Number(v);
}

function checkLatLng(lat, lng) {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw validation('lat must be a number between -90 and 90');
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) throw validation('lng must be a number between -180 and 180');
  return { lat, lng };
}

// Extract coordinates from a body that may nest them ({location:{lat,lng}})
// or flatten them ({lat,lng} / {latitude,longitude}).
function extractLatLng(obj) {
  if (!obj || typeof obj !== 'object') return null;
  let lat = latFrom(obj);
  let lng = lngFrom(obj);
  if ((lat === undefined || lng === undefined) && obj.location) {
    if (lat === undefined) lat = latFrom(obj.location);
    if (lng === undefined) lng = lngFrom(obj.location);
  }
  if ((lat === undefined || lng === undefined) && obj.coordinates) {
    if (lat === undefined) lat = latFrom(obj.coordinates);
    if (lng === undefined) lng = lngFrom(obj.coordinates);
  }
  if (lat === undefined && lng === undefined) return null;
  return checkLatLng(lat, lng);
}

function requireLatLng(obj, field = 'location') {
  const coords = extractLatLng(obj);
  if (!coords) throw validation(`${field} with lat and lng is required`);
  return coords;
}

function toPositiveInt(value, fallback) {
  const n = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isFinite(n) || n < 0) throw validation('Value must be a non-negative number');
  return Math.floor(n);
}

function isUuid(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

module.exports = {
  bodyOf, requireString, optionalString, isValidEmail, requireEmail,
  latFrom, lngFrom, checkLatLng, extractLatLng, requireLatLng, toPositiveInt, isUuid,
};
