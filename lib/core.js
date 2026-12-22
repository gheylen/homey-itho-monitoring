'use strict';

const EventEmitter = require('events');
const { SessionManager } = require('./auth');
const { IthoClient } = require('./client');
const { ConfigManager, CONFIG_MAX_AGE_MS } = require('./config');
const { CODES, IthoError } = require('./errors');
const { EventLog } = require('./events');
const { createSafeLogger, redact } = require('./log');
const { passwordLogin } = require('./login');
const { Poller } = require('./poller');
const { Problems } = require('./problems');
const { maskEmail } = require('./status');
const { versionedStore } = require('./store');

/** Itho refreshes its values every 1 to 2 minutes and they are usually 5 to 10 minutes old: polling faster gains little. */
const METRICS_POLL_MS = 5 * 60 * 1000;
const METRICS_MAX_BACKOFF_MS = 30 * 60 * 1000;
/** A device that starts or is added polls this soon; several starting together share the poll. */
const METRICS_FIRST_POLL_MS = 1000;
/** The Flow action "read the values now" polls only when the last poll started at least this long ago. */
/** How often to look for problems that last, and to fetch a configuration that failed or aged again. */
const HOUSEKEEPING_MS = 30 * 60 * 1000;
const MANUAL_POLL_MIN_MS = 2 * 60 * 1000;
/** Pairing asks Itho for the heat pumps' model, type and serial number; the metrics poll asks again at most this often. */
const DEVICE_INFO_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * App-wide state without the Homey SDK: the portal configuration, the one
 * Itho login the app holds (in app settings, lib/store.js), the API client
 * the devices share, the Itho data problems, and the metrics poll: one
 * latestmetrics call for all heat pumps, handed to each device. Each poll
 * also keeps the session fresh (lib/auth.js ensureFresh). app.js wires it
 * to the SDK.
 *
 * Events: 'login_expired' (once per expiry), 'session_replaced', and
 * 'data_problem' (what) once per problem that lasted an hour (lib/problems.js).
 * Every log line, redacted, also goes to the status page's event list.
 */
class AppCore extends EventEmitter {
  /**
   * @param {object} o
   * @param {{ get(k: string): any, set(k: string, v: any): void }} o.settings
   * @param {Function} o.transport see lib/http.js
   * @param {{ setTimeout, clearTimeout, setInterval, clearInterval }} o.timers
   */
  constructor({
    settings, transport, log = () => {}, timers, now = Date.now, randomUUID, login = passwordLogin, t,
  }) {
    super();
    this.store = versionedStore(settings);
    this.transport = transport;
    this.timers = timers;
    this.now = now;
    this.passwordLogin = login;
    this.events = new EventLog({ now, redact: (text) => this.redact(text) });
    this.log = this.wrapLog(log);
    this.problems = new Problems({
      now, log: this.log, onLasting: (what, scope) => this.emit('data_problem', what, scope), ...(t ? { t } : {}),
    });
    this.config = new ConfigManager({
      transport, store: this.store, log: this.log, now, problems: this.problems,
    });
    this.sessions = new SessionManager({
      store: this.store,
      transport,
      config: this.config,
      log: this.log,
      now,
      login,
      problems: this.problems,
      onExpired: (reason) => this._onExpired(reason),
    });
    this.client = new IthoClient({
      transport, config: this.config, sessions: this.sessions, log: this.log, now, problems: this.problems, isRemoved: (id) => this._removed.has(id), ...(randomUUID ? { randomUUID } : {}),
    });
    this.metricsPoller = new Poller({
      intervalMs: () => METRICS_POLL_MS,
      run: () => this.pollMetrics(),
      maxBackoffMs: METRICS_MAX_BACKOFF_MS,
      timers,
    });
    this._listeners = new Map();
    this._timer = null;
    this._userLogin = null;
    /** How often the last heat pump was deleted. */
    this._emptied = 0;
    /** The heat pumps deleted since the app started. */
    this._removed = new Set();
    /** A login from pairing, held until a heat pump it found is added (adopt). */
    this._pending = null;
    this._lastTried = null;
    this._lastPollAt = 0;
    this._pollError = null;
    /** heat pump id (lower case) → `{ model, type, serial }` from the last device query, for its settings only. */
    this._deviceInfo = new Map();
    /** When the device query last ran (also in app settings, so a restart does not repeat it). */
    this._infoCheckedAt = null;
    this._infoCheck = null;
  }

  /** Itho's model, type and serial number of a heat pump, from the last device query since the app started; else null. */
  deviceInfo(deviceId) {
    return this._deviceInfo.get(String(deviceId).toLowerCase()) || null;
  }

  _keepDeviceInfo(devices) {
    this._deviceInfo = new Map(devices.map((d) => [d.deviceIdent.toLowerCase(), { model: d.model, type: d.type, serial: d.serial }]));
    this._infoCheckedAt = this.now();
    for (const listener of this._listeners.values()) {
      if (typeof listener.onDeviceInfo !== 'function') continue;
      Promise.resolve().then(() => listener.onDeviceInfo())
        .catch((err) => this.log(`Updating the heat pump details failed: ${err.message}`));
    }
  }

  _saveInfoCheck() {
    try {
      this.store.set('deviceInfoCheckedAt', this._infoCheckedAt);
    } catch (err) {
      this.log(`Could not store when the heat pump details were asked: ${err.message}`);
    }
  }

  /**
   * After a good metrics poll, at most once a day: the device query pairing
   * makes, so the heat pumps' settings show Itho's current details. It runs
   * beside the poll, and a failure only logs.
   */
  _checkDeviceInfo() {
    if (this._infoCheck) return;
    const last = this._infoCheckedAt === null ? this.store.get('deviceInfoCheckedAt') : this._infoCheckedAt;
    if (Number.isFinite(last) && this.now() - last < DEVICE_INFO_EVERY_MS) return;
    const { session } = this.sessions;
    if (!session) return;
    this._infoCheckedAt = this.now();
    this._saveInfoCheck();
    this._infoCheck = this.client.discoverDevices(session)
      .then((devices) => this._keepDeviceInfo(devices))
      .catch((err) => this.log(`Heat pump details not updated: ${err.message}`))
      .finally(() => {
        this._infoCheck = null;
      });
  }

  /** Values that must never reach a log: login, session, api key (as stored and decoded). */
  secrets() {
    if (!this.sessions) return [];
    const out = [...this.sessions.secrets()];
    if (this._lastTried) out.push(this._lastTried.email, this._lastTried.password);
    const cfg = this.config.current;
    if (cfg && cfg.apiKey) {
      out.push(cfg.apiKey);
      out.push(Buffer.from(cfg.apiKey, 'base64').toString('utf8'));
    }
    return out;
  }

  /** A redacting wrapper for a log function (the app's, the devices'); each line also goes to the event list. */
  wrapLog(fn) {
    return createSafeLogger((line) => {
      fn(line);
      this.events.add(line);
    }, () => this.secrets());
  }

  redact(text) {
    return redact(text, this.secrets());
  }

  get loginExpired() {
    return this.sessions.expired;
  }

  async start() {
    const refresh = async (options) => {
      try {
        await this.config.refresh(options);
      } catch (err) {
        this.log(`Portal configuration not refreshed: ${err.message}`);
      }
    };
    await refresh();
    this._timer = this.timers.setInterval(() => {
      // polling stops once the login expired, and a problem may outlast that
      this.problems.check();
      if (this.config.ageMs() >= CONFIG_MAX_AGE_MS) refresh({ force: true }).catch(() => {});
    }, HOUSEKEEPING_MS);
  }

  stop() {
    if (this._timer) this.timers.clearInterval(this._timer);
    this._timer = null;
    this.metricsPoller.stop();
  }

  /** A device joins the shared metrics poll: `{ onMetrics(json), onMetricsError(err) }`. */
  attach(deviceId, listener) {
    this._listeners.set(deviceId, listener);
    this._removed.delete(deviceId);
    if (!this.sessions.expired) this.metricsPoller.start(METRICS_FIRST_POLL_MS);
  }

  /** A device stops (app stop, or before its removal). */
  detach(deviceId) {
    this._listeners.delete(deviceId);
    if (this._listeners.size === 0) this.metricsPoller.stop();
  }

  /** A heat pump was deleted: its problems go, and with the last one the stored login and session. `others`: how many are left, starting ones too. */
  remove(deviceId, { others = 0 } = {}) {
    this.detach(deviceId);
    this._removed.add(deviceId);
    this.problems.forget(deviceId);
    if (this._listeners.size > 0 || others > 0) return;
    this._emptied += 1;
    this.sessions.forget();
    this.log('The last heat pump was removed; the stored Itho login is forgotten');
  }

  /**
   * The Flow action "read the values now": join a poll that is running, else
   * poll now, unless one started less than 2 minutes ago (its values are as
   * fresh, and its failure is the answer).
   */
  refreshMetrics() {
    if (this.sessions.expired) return Promise.reject(new IthoError(CODES.LOGIN_EXPIRED, 'the login expired'));
    if (this.metricsPoller.busy) return this.metricsPoller.trigger();
    if (this.now() - this._lastPollAt < MANUAL_POLL_MIN_MS) return this._pollError ? Promise.reject(this._pollError) : Promise.resolve();
    return this.metricsPoller.trigger();
  }

  /** One latestmetrics call for every attached heat pump; each device takes its own part. */
  async pollMetrics() {
    const listeners = [...this._listeners.entries()];
    if (listeners.length === 0 || this.sessions.expired) return;
    this._lastPollAt = this.now();
    let json;
    try {
      json = await this.client.latestMetrics(listeners.map(([id]) => id));
    } catch (err) {
      this._pollError = err;
      for (const [id, listener] of listeners) {
        // a heat pump removed while the request ran gets nothing
        if (this._listeners.get(id) !== listener) continue;
        await Promise.resolve(listener.onMetricsError(err)).catch((e) => this.log(`Metrics error handling failed: ${e.message}`));
      }
      throw err;
    } finally {
      this.problems.check();
    }
    this._pollError = null;
    for (const [id, listener] of listeners) {
      if (this._listeners.get(id) !== listener) continue;
      await Promise.resolve(listener.onMetrics(json)).catch((e) => this.log(`Applying metrics failed: ${e.message}`));
    }
    try {
      this._checkDeviceInfo();
    } catch (err) {
      this.log(`Heat pump details not updated: ${err.message}`);
    }
  }

  /** The app's part of the status page (lib/status.js): nothing secret, the e-mail address masked. */
  status() {
    const { session, credentials } = this.sessions;
    const now = this.now();
    let login = 'none';
    if (this.sessions.expired) login = 'expired';
    else if (session) login = 'ok';
    const nextLoginAt = this.sessions.expired ? 0 : this.sessions.loginWaitUntil();
    // Itho's sessions carry no expiry; a failed login says enough then
    if (login === 'ok' && (nextLoginAt > 0 || (session.expiresAt !== null && session.expiresAt <= now))) login = 'failing';
    const nextRenewalAt = this.sessions.renewDueAt();
    return {
      account: credentials ? maskEmail(credentials.email) : null,
      login,
      expiresAt: session ? session.expiresAt : null,
      nextRenewalAt: !this.sessions.expired && nextRenewalAt > now ? nextRenewalAt : null,
      nextLoginAt: nextLoginAt > now ? nextLoginAt : null,
      problems: this.problems.list(),
      events: this.events.list(),
    };
  }

  _onExpired(reason) {
    this.metricsPoller.stop();
    this.emit('login_expired', reason);
  }

  /**
   * Log in from pairing or repair with e-mail address and password, and make
   * it the app's login once it checks out: the account must see a heat pump,
   * and every heat pump already added (`deviceIds`), since the app holds one
   * Itho account. Returns `[{ deviceIdent, type, model }]` for the pairing
   * list; the serial number stays here (deviceInfo). A second submit with
   * the same e-mail address and password on the same page joins the login in flight; other
   * ones run after it, with their own answer. A login from `pairing` is held
   * in memory until a heat pump it found is added (adopt); one from repair
   * is stored at once.
   */
  login({
    email, password, deviceIds = [], pairing = false,
  }) {
    const credentials = { email: String(email || '').trim(), password: String(password || '') };
    if (!credentials.email || !credentials.password) {
      return Promise.reject(new IthoError(CODES.BAD_CREDENTIALS, 'login: the e-mail address or password is empty'));
    }
    const running = this._userLogin;
    if (running && running.email === credentials.email && running.password === credentials.password && running.pairing === pairing) return running.promise;
    const attempt = { ...credentials, pairing };
    // waits for a login with other credentials; that login's caller gets its error
    attempt.promise = (running ? running.promise.catch(() => {}) : Promise.resolve())
      .then(() => this._login(credentials, deviceIds, pairing))
      .finally(() => {
        if (this._userLogin === attempt) this._userLogin = null;
      });
    this._userLogin = attempt;
    return attempt.promise;
  }

  async _login(credentials, deviceIds, pairing) {
    // kept for redaction, also when the login fails and nothing is stored
    this._lastTried = credentials;
    const emptied = this._emptied;
    const config = await this.config.ensure();
    const { session } = await this.passwordLogin({
      transport: this.transport, config, ...credentials, log: this.log, now: this.now, problems: this.problems,
    });
    const devices = await this.client.discoverDevices(session);
    if (devices.length === 0) throw new IthoError(CODES.NO_DEVICES, 'no heat pump (WPU) on this account');
    const seen = new Set(devices.map((d) => d.deviceIdent.toLowerCase()));
    if (deviceIds.some((id) => !seen.has(String(id).toLowerCase()))) {
      throw new IthoError(CODES.DEVICE_NOT_FOUND, 'this account does not see every heat pump already added');
    }
    this._keepDeviceInfo(devices);
    if (pairing) {
      this._pending = {
        session, credentials, count: devices.length, ids: new Set(devices.map((d) => d.deviceIdent.toLowerCase())),
      };
      this.log(`Login checked: ${devices.length} heat pump(s) on this account; it is stored once one is added`);
    } else {
      // the last heat pump was deleted while its owner logged in again: nothing is kept
      if (emptied !== this._emptied) throw new IthoError(CODES.DEVICE_NOT_FOUND, 'the heat pump was deleted meanwhile');
      this._store(session, credentials, devices.length);
    }
    return devices.map(({ deviceIdent, type, model }) => ({ deviceIdent, type, model }));
  }

  /**
   * A heat pump is being added: when the login held from pairing found it,
   * that login becomes the app's login. Returns whether it did.
   */
  adopt(deviceId) {
    const pending = this._pending;
    if (!pending || !pending.ids.has(String(deviceId).toLowerCase())) return false;
    this._pending = null;
    this._store(pending.session, pending.credentials, pending.count);
    return true;
  }

  _store(session, credentials, count) {
    const wasExpired = this.sessions.expired;
    this.sessions.replace(session, credentials);
    this._saveInfoCheck();
    this.log(`Logged in: ${count} heat pump(s) on this account${wasExpired ? '; resuming after an expired login' : ''}`);
    this.emit('session_replaced');
    if (this._listeners.size > 0) this.metricsPoller.start(0);
  }
}

/**
 * "Itho", the type and the model before " - " (after it Itho's portal puts a
 * model code: type WPU, model "5G - 12345" makes "Itho WPU 5G"). An empty
 * type is left out, and neither Itho nor the type is named twice.
 */
function ithoName(type, model) {
  const base = model.split(' - ')[0].trim();
  if (/^itho/i.test(base)) return base;
  const typeFirst = type && base.toLowerCase().startsWith(`${type.toLowerCase()} `);
  const name = type && !typeFirst ? `${type} ${base}` : base;
  return /^itho/i.test(name) ? name : `Itho ${name}`;
}

/**
 * The pairing list: the heat pumps found that are not added yet, each named
 * by ithoName, numbered only when two get the same name; `fallbackName` for
 * a heat pump without a model name. The serial number is never used.
 */
function pairingList(found, { added = [], fallbackName }) {
  const known = new Set(added.map((id) => String(id).toLowerCase()));
  const fresh = found.filter((d) => !known.has(d.deviceIdent.toLowerCase()));
  const names = fresh.map((d) => (d.model ? ithoName(d.type || '', d.model) : fallbackName));
  const seen = new Map();
  return fresh.map((d, i) => {
    const shared = names.filter((n) => n === names[i]).length > 1;
    const nth = (seen.get(names[i]) || 0) + 1;
    seen.set(names[i], nth);
    return { name: shared ? `${names[i]} (${nth})` : names[i], data: { id: d.deviceIdent } };
  });
}

module.exports = { AppCore, pairingList };
