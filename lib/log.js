'use strict';

/**
 * Log redaction, a second line of defence: lib/ never builds a log line or
 * error message from a URL, header, response body or session value in the
 * first place. This catches what slips through anyway.
 */

const PATTERNS = [
  // JWTs (header and payload are base64url JSON, so they start with eyJ)
  [/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[jwt]'],
  // Authorization header values
  [/\b(Hmac|Bearer)\s+\S+/gi, '$1 [redacted]'],
  // secrets as query parameters or JSON fields
  [/\b(refresh_token|refreshToken|state|api_key|apiKey)(["']?\s*[=:]\s*["']?)[^&\s"',}]+/gi, '$1$2[redacted]'],
];

/** Every secret is replaced at any length: a short password costs a garbled log line, never a leak. */
function redact(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    out = out.split(secret).join('[redacted]');
    // an e-mail address may come back in another case
    if (secret.includes('@')) out = out.replace(new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[redacted]');
  }
  for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
  return out;
}

function stringify(arg) {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

/** Wrap a log function so every line is redacted against `getSecrets()` and the patterns above. */
function createSafeLogger(log, getSecrets = () => []) {
  return (...args) => {
    let secrets = [];
    try {
      secrets = getSecrets() || [];
    } catch {
      secrets = [];
    }
    log(redact(args.map(stringify).join(' '), secrets));
  };
}

module.exports = { redact, createSafeLogger };
