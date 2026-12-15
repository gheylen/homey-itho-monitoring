'use strict';

const https = require('https');
const { URL } = require('url');
const { CODES, IthoError } = require('./errors');

/** The socket may stay quiet this long. */
const DEFAULT_TIMEOUT_MS = 20000;
/** The whole answer must be in within this long, however slowly it trickles. */
const DEFAULT_DEADLINE_MS = 60000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * A request description that is safe to log: method, host and path, with a
 * heat pump's id as {id}. Query strings carry the session state and refresh
 * token, so they never appear here.
 */
function describeRequest(method, url) {
  try {
    const u = new URL(url);
    return `${method} ${u.host}${u.pathname.replace(UUID_RE, '{id}')}`;
  } catch {
    return String(method);
  }
}

/**
 * The transport contract used across lib/: an async function taking
 * `{ method, url, headers, body, timeoutMs?, deadlineMs?, maxBytes? }` (body
 * is a string or undefined) and resolving to `{ status, headers, body }`
 * (body is a string). `timeoutMs` bounds a quiet socket, `deadlineMs` the
 * whole request: past it the socket is destroyed. Tests pass a fake with the
 * same contract, or a fake `request` in place of https.request.
 */
function httpsTransport({
  timeoutMs = DEFAULT_TIMEOUT_MS, deadlineMs = DEFAULT_DEADLINE_MS, userAgent = 'homey-itho-monitoring',
  request: send = https.request, timers = { setTimeout, clearTimeout },
} = {}) {
  return function request({
    method, url, headers = {}, body, timeoutMs: requestTimeoutMs, deadlineMs: requestDeadlineMs, maxBytes,
  }) {
    const limit = maxBytes || MAX_BODY_BYTES;
    const deadline = requestDeadlineMs || deadlineMs;
    let timer = null;
    return new Promise((resolve, reject) => {
      let u;
      try {
        u = new URL(url);
      } catch {
        reject(new IthoError(CODES.NETWORK, 'Invalid request URL'));
        return;
      }
      if (u.protocol !== 'https:') {
        reject(new IthoError(CODES.NETWORK, 'Only https requests are allowed'));
        return;
      }
      const label = describeRequest(method, url);
      const allHeaders = {
        'User-Agent': userAgent,
        Accept: 'application/json, text/plain, */*',
        ...headers,
      };
      if (body !== undefined) allHeaders['Content-Length'] = Buffer.byteLength(body);

      const req = send(u, { method, headers: allHeaders, timeout: requestTimeoutMs || timeoutMs }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > limit) {
            req.destroy(new IthoError(CODES.BAD_RESPONSE, `Response too large on ${label}`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          // a cut-off answer is never taken as whole
          if (size > limit) return;
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', () => reject(new IthoError(CODES.NETWORK, `Connection dropped on ${label}`, { transient: true })));
      });
      req.on('timeout', () => req.destroy(new IthoError(CODES.NETWORK, `Timeout on ${label}`, { transient: true })));
      timer = timers.setTimeout(() => req.destroy(new IthoError(CODES.NETWORK, `No complete answer within ${deadline / 1000} s on ${label}`, {
        transient: true,
      })), deadline);
      req.on('error', (err) => {
        if (err instanceof IthoError) reject(err);
        // err.message can quote the URL; only the error code is kept.
        else reject(new IthoError(CODES.NETWORK, `Network error on ${label}: ${err.code || 'unknown'}`, { transient: true }));
      });
      if (body !== undefined) req.write(body);
      req.end();
    }).finally(() => {
      if (timer !== null) timers.clearTimeout(timer);
    });
  };
}

/** Append query parameters to a URL that may already carry a query. */
function withQuery(url, params) {
  const parts = Object.entries(params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  if (parts.length === 0) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${parts.join('&')}`;
}

/** Parse a JSON response body; the error never quotes the body. */
function parseJsonBody(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new IthoError(CODES.BAD_RESPONSE, `${label}: the response is not JSON`);
  }
}

module.exports = {
  httpsTransport, withQuery, parseJsonBody,
};
