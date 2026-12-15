'use strict';

const { CODES, IthoError } = require('./errors');
const { decodeJwt } = require('./jwt');

/** Renew this long before the session's expiry; requests come every 5 minutes, so one of them renews in time. */
const RENEW_LEAD_MS = 10 * 60 * 1000;
/** A session whose expiry is unknown is renewed this long after it was obtained (Itho's sessions last 60 minutes). */
const UNKNOWN_EXPIRY_RENEW_MS = 30 * 60 * 1000;

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * The only session fields kept: never the token's user data (e-mail address,
 * role). `obtainedAt` is when the app got the session and `origin` how
 * ('login' or 'renewal'), set by lib/auth.js.
 */
function cleanSession({
  state, refreshToken, appId, expiresAt, obtainedAt, origin,
}) {
  return {
    state,
    refreshToken: refreshToken || null,
    appId: appId || null,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
    ...(Number.isFinite(obtainedAt) ? { obtainedAt } : {}),
    ...(origin ? { origin } : {}),
  };
}

/** Session from the portal's JWT: `session.{state, refresh_token, application_id}`, expiring at the token's `exp`. */
function sessionFromJwt(token) {
  const { payload } = decodeJwt(token);
  const s = payload.session && typeof payload.session === 'object' ? payload.session : {};
  const state = nonEmpty(s.state);
  if (!state) throw new IthoError(CODES.BAD_RESPONSE, 'The token holds no session state');
  return cleanSession({
    state,
    refreshToken: nonEmpty(s.refresh_token),
    appId: nonEmpty(s.application_id),
    expiresAt: Number.isFinite(payload.exp) ? payload.exp * 1000 : null,
  });
}

/** When a session is due for renewal: 10 minutes before its expiry, or 30 minutes after it was obtained when that is unknown. */
function renewDueAt(session) {
  if (Number.isFinite(session.expiresAt)) return session.expiresAt - RENEW_LEAD_MS;
  return (Number.isFinite(session.obtainedAt) ? session.obtainedAt : 0) + UNKNOWN_EXPIRY_RENEW_MS;
}

module.exports = { cleanSession, renewDueAt, sessionFromJwt };
