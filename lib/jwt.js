'use strict';

const { CODES, IthoError } = require('./errors');

const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

function looksLikeJwt(text) {
  return typeof text === 'string' && JWT_RE.test(text.trim());
}

function base64UrlDecode(segment) {
  const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(b64 + '='.repeat((4 - (b64.length % 4)) % 4), 'base64');
}

/**
 * Decode a JWT without verifying it. Errors are generic on purpose: a JSON
 * parse error would quote the start of the token.
 */
function decodeJwt(token) {
  if (!looksLikeJwt(token)) throw new IthoError(CODES.BAD_RESPONSE, 'Not a token');
  const [h, p] = token.trim().split('.');
  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(h).toString('utf8'));
    payload = JSON.parse(base64UrlDecode(p).toString('utf8'));
  } catch {
    throw new IthoError(CODES.BAD_RESPONSE, 'The token could not be decoded');
  }
  if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') {
    throw new IthoError(CODES.BAD_RESPONSE, 'The token could not be decoded');
  }
  return { header, payload };
}

/**
 * The renewal endpoint answers with the JWT as a JSON string.
 * Returns null for anything else.
 */
function extractJwt(body) {
  if (typeof body !== 'string') return null;
  const text = body.trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return typeof parsed === 'string' && looksLikeJwt(parsed) ? parsed.trim() : null;
}

module.exports = {
  looksLikeJwt, decodeJwt, extractJwt,
};
