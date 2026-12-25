'use strict';

// One error format everywhere: {"error":{"code":"...","message":"..."}}
class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function apiError(status, code, message) {
  return new ApiError(status, code, message);
}

function validation(message) {
  return new ApiError(400, 'VALIDATION_ERROR', message);
}
function unauthorized(message = 'Authentication required') {
  return new ApiError(401, 'UNAUTHORIZED', message);
}
function forbidden(message = 'You do not have permission to do this') {
  return new ApiError(403, 'FORBIDDEN', message);
}
function notFound(message = 'Not found') {
  return new ApiError(404, 'NOT_FOUND', message);
}
function conflict(code, message) {
  return new ApiError(409, code, message);
}

// Express error-handling middleware. Must stay registered last.
function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  }
  // Postgres unique-violation etc. that slipped through as a plain error.
  if (err && err.code === '23505') {
    return res.status(409).json({ error: { code: 'CONFLICT', message: 'Resource already exists' } });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is not valid JSON' } });
  }
  console.error(err);
  return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
}

function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` } });
}

module.exports = { ApiError, apiError, validation, unauthorized, forbidden, notFound, conflict, errorHandler, notFoundHandler };
