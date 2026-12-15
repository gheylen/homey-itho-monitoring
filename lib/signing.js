'use strict';

const crypto = require('crypto');
const { SIGNING } = require('./contract');

/**
 * HMAC signing for Itho's monitoring API, as its portal does it:
 *
 *   sig  = base64(HMAC_SHA256(key = base64decode(api_key),
 *            msg = app_id + METHOD + lower(encodeURIComponent(fullUrl))
 *                  + unix_seconds + nonce + bodyHash + state))
 *   Authorization: Hmac <app_id>:<sig>:<nonce>:<unix_seconds>:<state>
 *
 * bodyHash is base64(MD5(body)) for a request with a body, else ''. `body` is
 * the exact string sent on the wire (JSON.stringify of the payload).
 */

function bodyHash(body) {
  if (body === undefined || body === null || body === '') return '';
  return crypto.createHash('md5').update(body, 'utf8').digest('base64');
}

function signingMessage({
  appId, method, url, timestamp, nonce, hash, state,
}) {
  return `${appId}${String(method).toUpperCase()}${encodeURIComponent(url).toLowerCase()}${timestamp}${nonce}${hash}${state}`;
}

function hmacAuthorization({
  apiKeyB64, appId, state, method, url, body, timestamp, nonce,
}) {
  const ts = String(timestamp);
  const message = signingMessage({
    appId, method, url, timestamp: ts, nonce, hash: bodyHash(body), state,
  });
  const sig = crypto
    .createHmac('sha256', Buffer.from(apiKeyB64, 'base64'))
    .update(message, 'utf8')
    .digest('base64');
  return `${SIGNING.scheme} ${appId}:${sig}:${nonce}:${ts}:${state}`;
}

module.exports = { bodyHash, signingMessage, hmacAuthorization };
