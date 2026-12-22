'use strict';

const { SSO } = require('./contract');
const { CODES, IthoError } = require('./errors');
const { withQuery } = require('./http');
const { extractJwt } = require('./jwt');
const { passwordLogin } = require('./login');
const { NO_PROBLEMS, problem, problemTag } = require('./problems');
const { cleanSession, renewDueAt, sessionFromJwt } = require('./session');

/** A hard floor: the renewal endpoint is never called more often than this, whatever expiry the server reports. */
const MIN_RENEW_INTERVAL_MS = 5 * 60 * 1000;
/** At most one automatic full login per this period; failures double it, up to the cap. */
const LOGIN_MIN_INTERVAL_MS = 15 * 60 * 1000;
const LOGIN_MAX_BACKOFF_MS = 4 * 60 * 60 * 1000;
/** Login failures that need the user: repeating them could lock the account at B2C, or cannot succeed. */
/** The data problem while Itho refuses sessions from a fresh login (lib/problems.js, area login). */
const LOGIN_REFUSED = problem('login_refused');
const FATAL_LOGIN_CODES = Object.freeze([CODES.BAD_CREDENTIALS, CODES.ACCOUNT_LOCKED, CODES.LOGIN_UNSUPPORTED, CODES.LOGIN_TWO_STEP]);

/**
 * Renew a session the way the portal does: GET
 * {end_point}/sso/session/validate?refresh_token=..&state=.. answers with a
 * new JWT; returns the new session. Throws LOGIN_EXPIRED when the server
 * rejects the session, and a transient error (network, 5xx, 429) when it
 * may work later.
 */
async function renewSession({ transport, config, session }) {
  if (!session || !session.refreshToken) {
    throw new IthoError(CODES.LOGIN_EXPIRED, 'no refresh token to renew the session with');
  }
  const url = withQuery(`${config.authEndpoint}${SSO.validatePath}`, {
    [SSO.validateParams.refreshToken]: session.refreshToken,
    [SSO.validateParams.state]: session.state,
  });
  let res;
  try {
    res = await transport({ method: 'GET', url, headers: { Accept: 'application/json, text/plain, */*' } });
  } catch (err) {
    const reason = err instanceof IthoError ? err.message : 'network error';
    throw new IthoError(CODES.NETWORK, `session renewal failed: ${reason}`, { transient: true });
  }
  if (res.status === 408 || res.status === 429 || res.status >= 500) {
    throw new IthoError(CODES.HTTP, `session renewal: HTTP ${res.status}`, { status: res.status, transient: true });
  }
  if (res.status === 404) {
    throw new IthoError(CODES.LOGIN_EXPIRED, 'session renewal: HTTP 404', {
      status: 404, problem: problemTag('login', `session renewal: HTTP 404 on ${SSO.validatePath}`),
    });
  }
  if (res.status < 200 || res.status >= 300) {
    throw new IthoError(CODES.LOGIN_EXPIRED, `session renewal rejected: HTTP ${res.status}`, { status: res.status });
  }
  const jwt = extractJwt(res.body);
  if (!jwt) {
    throw new IthoError(CODES.LOGIN_EXPIRED, 'session renewal returned no token', {
      problem: problemTag('login', 'session renewal: the answer holds no token'),
    });
  }

  // No signature check: the token comes straight from Itho's SSO over TLS and the key would come from
  // the same server, so a check adds no trust, while a key rotation would lock the app out.
  let next;
  try {
    next = sessionFromJwt(jwt);
  } catch {
    throw new IthoError(CODES.LOGIN_EXPIRED, 'session renewal returned an unusable token', {
      problem: problemTag('login', 'session renewal: the token holds no session'),
    });
  }
  return cleanSession({
    state: next.state,
    refreshToken: next.refreshToken,
    appId: next.appId || session.appId,
    expiresAt: next.expiresAt,
  });
}

function formatExpiry(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : 'unknown';
}

/**
 * Owns the app's one Itho login (app settings): `session`, `credentials`
 * (e-mail address and password, for logging in again), `loginBackoff` and
 * `loginExpired`.
 *
 * Getting a new session is single-flight: callers that need one together
 * (devices hitting a 401 at once) share one renewal or login. A session is
 * renewed when a request finds it due (lib/session.js renewDueAt); renewal
 * comes first, a full login with the stored credentials is the fallback.
 * Automatic logins run at most once per 15 minutes, backing off on failure,
 * and stop for good on a refusal until the user repairs.
 */
class SessionManager {
  constructor({
    store, transport, config, log = () => {}, now = Date.now, onExpired = () => {}, login = passwordLogin, problems = NO_PROBLEMS,
  }) {
    this.store = store;
    this.problems = problems;
    this.transport = transport;
    this.config = config;
    this.log = log;
    this.now = now;
    this.onExpired = onExpired;
    this.login = login;
    this._inflight = null;
    this._lastRenewAt = 0;
    this._generation = 0;
    /** The kinds of request Itho refuses on a fresh login, and the last login counted for it. */
    this._refusing = new Set();
    this._refusedState = null;
    /** The user removed the last heat pump: a request still under way finds no login, and none expired. */
    this._forgotten = false;
  }

  get session() {
    const s = this.store.get('session');
    return s && typeof s === 'object' && typeof s.state === 'string' && s.state ? s : null;
  }

  get credentials() {
    const c = this.store.get('credentials');
    return c && typeof c === 'object' && typeof c.email === 'string' && c.email
      && typeof c.password === 'string' && c.password ? c : null;
  }

  get expired() {
    return this.store.get('loginExpired') === true;
  }

  /** Secrets to redact from logs. */
  secrets() {
    const s = this.session;
    const c = this.credentials;
    return [
      ...(s ? [s.state, s.refreshToken] : []),
      ...(c ? [c.email, c.password] : []),
    ].filter(Boolean);
  }

  /** When the current session is due for renewal (epoch ms), or null without one. */
  renewDueAt() {
    const s = this.session;
    return s ? renewDueAt(s) : null;
  }

  /**
   * A session just obtained, stamped with when and how; an expiry sooner
   * than the next renewal may run cannot be right and counts as unknown.
   */
  _fresh(session, origin) {
    const now = this.now();
    let { expiresAt } = session;
    if (Number.isFinite(expiresAt) && expiresAt <= now + MIN_RENEW_INTERVAL_MS) {
      this.log(`The new session's expiry (${formatExpiry(expiresAt)}) is already due; treating it as unknown`);
      expiresAt = null;
    }
    return cleanSession({
      ...session, expiresAt, obtainedAt: now, origin,
    });
  }

  /** A login from pairing or repair: the new session and credentials, and a clean slate. */
  replace(session, credentials) {
    this._generation += 1;
    this._forgotten = false;
    this._refusing.clear();
    this._lastRenewAt = this.now();
    this.store.set('session', this._fresh(session, 'login'));
    this.store.set('credentials', { email: credentials.email, password: credentials.password });
    this.store.set('loginBackoff', null);
    this.store.set('loginExpired', false);
  }

  /** The last heat pump was removed: forget the login entirely. */
  forget() {
    this._generation += 1;
    this._forgotten = true;
    this._refusing.clear();
    for (const key of ['session', 'credentials', 'loginBackoff', 'loginExpired']) this.store.set(key, null);
  }

  /**
   * The session to sign the next request with: obtained first when there is
   * none, renewed first when it is due. A renewal that fails while the
   * session still works keeps it: the next request tries again.
   */
  async ensureFresh() {
    if (this.expired) throw new IthoError(CODES.LOGIN_EXPIRED, 'the login expired');
    const s = this.session;
    if (!s) return this.renew();
    if (this.now() < renewDueAt(s)) return s;
    try {
      return await this.renew();
    } catch (err) {
      // the session is kept only while it is still the stored one (not replaced or forgotten meanwhile)
      const stored = this.session;
      if (err.code === CODES.LOGIN_EXPIRED || !this._stillValid(s) || !stored || stored.state !== s.state) throw err;
      this.log(`Session renewal failed (${err.message}); the current session is kept until the next try`);
      return s;
    }
  }

  /** A new session: renewal, else a full login. Single-flight. */
  renew() {
    return this._single(() => this._refresh());
  }

  /**
   * After Itho refused `refused` (HTTP 401): a session from a renewal is
   * replaced by a full login (Itho may refuse renewed sessions), one from a
   * full login is renewed. A session replaced meanwhile is returned as it is.
   */
  afterRefusal(refused) {
    return this._single(async () => {
      if (this.expired) throw new IthoError(CODES.LOGIN_EXPIRED, 'the login expired');
      const current = this.session;
      if (current && refused && current.state !== refused.state) return current;
      // the last heat pump was removed while its request ran: nothing expired
      if (!current && !this.credentials) return this._replacedSession();
      if (current && current.origin === 'renewal') {
        const generation = this._generation;
        const config = await this.config.ensure();
        // a repair while the configuration was fetched brought a new session: no second login
        if (generation !== this._generation) return this._replacedSession();
        return this._loginAgain(config, current);
      }
      return this._refresh();
    });
  }

  /**
   * The session that replaced the one being renewed (a repair, or the last
   * heat pump removed, happened meanwhile); without one there is no login.
   */
  _replacedSession() {
    const s = this.session;
    if (!s) throw new IthoError(CODES.LOGIN_FAILED, 'the stored login was removed meanwhile', { transient: true });
    return s;
  }

  _single(fn) {
    if (!this._inflight) {
      this._inflight = fn().finally(() => {
        this._inflight = null;
      });
    }
    return this._inflight;
  }

  /** Whether a session may still work: an unknown expiry counts as valid. */
  _stillValid(session) {
    return Boolean(session) && (!Number.isFinite(session.expiresAt) || this.now() < session.expiresAt);
  }

  async _refresh() {
    if (this.expired) throw new IthoError(CODES.LOGIN_EXPIRED, 'the login expired');
    const generation = this._generation;
    const config = await this.config.ensure();
    if (generation !== this._generation) return this._replacedSession();
    const current = this.session;
    const renewable = current && current.refreshToken;
    if (renewable && this.now() - this._lastRenewAt < MIN_RENEW_INTERVAL_MS && this._stillValid(current)) {
      // renewed or logged in less than 5 minutes ago: keep that session
      return current;
    }
    if (renewable && this.now() - this._lastRenewAt >= MIN_RENEW_INTERVAL_MS) {
      this._lastRenewAt = this.now();
      try {
        const renewed = await renewSession({ transport: this.transport, config, session: current });
        // a repair during the renewal wins: its session is newer
        if (generation !== this._generation) return this._replacedSession();
        const session = this._fresh(renewed, 'renewal');
        this.store.set('session', session);
        // a refusal stays a problem until Itho accepts a request; a renewal does not prove that
        this.problems.observe('app', 'login', this._backoff().refused ? [LOGIN_REFUSED] : []);
        this.log(`Session renewed; expires ${formatExpiry(session.expiresAt)}`
          + `${session.refreshToken ? '' : '; no refresh token came back, so the next renewal is a full login'}`);
        return session;
      } catch (err) {
        if (err.problem) this.problems.seen('app', err.problem.area, err.problem.what);
        if (generation !== this._generation) return this._replacedSession();
        // A transient failure while the session may still work: the next request tries again.
        if (err.code !== CODES.LOGIN_EXPIRED && this._stillValid(current)) throw err;
        this.log(`Session renewal failed (${err.message}); logging in again`);
      }
    }
    return this._loginAgain(config, current);
  }

  /** When the next full login may run after a failed one (epoch ms; 0 when none failed). */
  loginWaitUntil() {
    const { nextAt, failures, refused } = this._backoff();
    return failures > 0 || refused ? nextAt : 0;
  }

  _backoff() {
    const b = this.store.get('loginBackoff');
    return {
      nextAt: b && Number.isFinite(b.nextAt) ? b.nextAt : 0,
      failures: b && Number.isInteger(b.failures) && b.failures > 0 ? b.failures : 0,
      refused: Boolean(b && b.refused),
    };
  }

  /** Back off after the `failures`-th failed login in a row: 15 minutes, doubling up to 4 hours. */
  _failedLogin(backoff, failures, fromMs, refused) {
    const wait = Math.min(LOGIN_MIN_INTERVAL_MS * 2 ** (failures - 1), LOGIN_MAX_BACKOFF_MS);
    const nextAt = Math.max(backoff.nextAt, fromMs + wait);
    this.store.set('loginBackoff', { nextAt, failures, refused });
    return nextAt;
  }

  /**
   * Itho refused a session from a full login (HTTP 401 twice): that login
   * failed, whatever the password check said. The logins back off as after
   * any failed login, and it is a data problem until Itho accepts a request.
   */
  refusedAfterLogin(session, what = '') {
    if (!session || session.origin !== 'login' || session.state !== (this.session && this.session.state)) return;
    this._refusing.add(what);
    // one login, however many of its requests Itho refuses
    if (this._refusedState === session.state) return;
    this._refusedState = session.state;
    const backoff = this._backoff();
    const failures = backoff.failures + 1;
    const nextAt = this._failedLogin(backoff, failures, this.now(), true);
    this.problems.seen('app', 'login', LOGIN_REFUSED);
    this.log(`Itho refused the session from a fresh login (${failures} in a row); next login not before ${formatExpiry(nextAt)}`);
  }

  /** Itho accepted a signed request: the logins that led to it worked, unless it still refuses another kind. */
  accepted(what = '') {
    this._refusing.delete(what);
    if (this._refusing.size > 0) return;
    const backoff = this._backoff();
    if (backoff.failures === 0 && !backoff.refused) return;
    this.store.set('loginBackoff', { nextAt: backoff.nextAt, failures: 0, refused: false });
    this.problems.over('app', 'login', LOGIN_REFUSED);
  }

  async _loginAgain(config, current) {
    const { credentials } = this;
    if (!credentials && this._forgotten) return this._replacedSession();
    if (!credentials) {
      const reason = current ? 'the session cannot be renewed and no login is stored' : 'no login is stored';
      this.markExpired(reason);
      throw new IthoError(CODES.LOGIN_EXPIRED, reason);
    }
    const startedAt = this.now();
    const backoff = this._backoff();
    if (startedAt < backoff.nextAt) {
      throw new IthoError(CODES.LOGIN_FAILED, `the next login attempt waits until ${formatExpiry(backoff.nextAt)}`, { transient: true });
    }
    // Claim the slot first and persist it, so a crash or restart cannot loop logins.
    this.store.set('loginBackoff', { nextAt: startedAt + LOGIN_MIN_INTERVAL_MS, failures: backoff.failures, refused: backoff.refused });
    const generation = this._generation;
    this.log('Logging in again with the stored e-mail address and password');
    try {
      const { session } = await this.login({
        transport: this.transport,
        config,
        email: credentials.email,
        password: credentials.password,
        log: this.log,
        now: this.now,
        problems: this.problems,
        keep: backoff.refused ? [LOGIN_REFUSED] : [],
      });
      if (generation !== this._generation) return this._replacedSession();
      this.store.set('session', this._fresh(session, 'login'));
      // the failures count on: only Itho accepting a request (accepted) proves the login worked
      this.store.set('loginBackoff', { nextAt: startedAt + LOGIN_MIN_INTERVAL_MS, failures: backoff.failures, refused: backoff.refused });
      this._lastRenewAt = this.now();
      const stored = this.session;
      this.log(`Logged in again; session expires ${formatExpiry(stored.expiresAt)}`);
      return stored;
    } catch (err) {
      if (generation !== this._generation) return this._replacedSession();
      if (FATAL_LOGIN_CODES.includes(err.code)) {
        this.markExpired(err.message);
        throw new IthoError(CODES.LOGIN_EXPIRED, err.message, { step: err.step });
      }
      // Itho was not even reached (the router was down): no failed login, just another try in 15 minutes
      if (err.step === 'initiate' && !err.status) throw err;
      const failures = backoff.failures + 1;
      const nextAt = this._failedLogin(backoff, failures, startedAt, backoff.refused);
      this.log(`Login failed (${err.message}); next attempt in ${Math.round((nextAt - startedAt) / 60000)} min`);
      throw err;
    }
  }

  /** Persist the expired state; `onExpired` runs only on the transition, so it fires once. */
  markExpired(reason) {
    const was = this.expired;
    this.store.set('loginExpired', true);
    if (!was) {
      this.log(`Login expired: ${reason}`);
      this.onExpired(reason);
    }
  }
}

module.exports = { SessionManager };
