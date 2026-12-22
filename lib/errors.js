'use strict';

/**
 * Error codes the app distinguishes. The driver maps each to a localized
 * message (`errors.<code>` in /locales). Messages built here never contain a
 * URL, header, response body or session value.
 */
const CODES = Object.freeze({
  BAD_CREDENTIALS: 'bad_credentials',
  ACCOUNT_LOCKED: 'account_locked',
  LOGIN_UNSUPPORTED: 'login_unsupported',
  LOGIN_TWO_STEP: 'login_two_step',
  LOGIN_FAILED: 'login_failed',
  LOGIN_EXPIRED: 'login_expired',
  AUTH_REJECTED: 'auth_rejected',
  HTTP: 'http_error',
  NETWORK: 'network_error',
  CONFIG: 'config_unavailable',
  NO_DEVICES: 'no_devices',
  DEVICE_NOT_FOUND: 'device_not_found',
  ALREADY_ADDED: 'already_added',
  BAD_RESPONSE: 'bad_response',
});

class IthoError extends Error {
  /**
   * @param {string} code one of CODES
   * @param {string} [message] a safe, secret-free description
   * @param {{ status?: number, transient?: boolean, step?: string, detail?: string, problem?: { area: string, what: string | object } }} [extra]
   *   `step` names the login step that failed; `detail` is a server message fit to show the user;
   *   `problem` marks a failure that means Itho serves something unexpected; `what` is a text or a problem() (lib/problems.js)
   */
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'IthoError';
    this.code = code;
    for (const key of ['status', 'transient', 'step', 'detail', 'problem']) {
      if (extra[key] !== undefined) this[key] = extra[key];
    }
  }
}

/** Failures that pass by themselves: their text says what happens next, `next.device` or `next.pairing` in /locales. */
const PASSING = Object.freeze([CODES.AUTH_REJECTED, CODES.HTTP, CODES.NETWORK, CODES.LOGIN_FAILED]);

/**
 * An error as the user reads it: the locale text of its code (`t` is Homey's __), with a server detail fit to show, and
 * for a passing failure what happens next: an added heat pump tries again by itself, someone who is pairing has to.
 */
function userMessage(err, t, { pairing = false } = {}) {
  const code = err && Object.values(CODES).includes(err.code) ? err.code : 'unknown';
  const text = PASSING.includes(code) ? `${t(`errors.${code}`)} ${t(pairing ? 'next.pairing' : 'next.device')}` : t(`errors.${code}`);
  return err && err.detail ? `${text} (${err.detail})` : text;
}

module.exports = { CODES, IthoError, userMessage };
