'use strict';

const {
  DEFAULT_PRESSURE_LIMIT, PRESSURE_LIMIT_MAX, PRESSURE_LIMIT_MIN, checkPressureLow, detectHeaterStarts,
} = require('./alerts');
const { CAPABILITIES, COUNTER_CAPABILITIES } = require('./capabilities');
const { EFFICIENCY_INDICES, scop12 } = require('./efficiency');
const { LOG_TYPE, METRICS } = require('./contract');
const { CODES, IthoError, userMessage } = require('./errors');
const {
  detectNewFaults, faultLogProblems, faultLogUnreadable, hasRecentFault, latestFault, parseFaults, seedSeen,
} = require('./faults');
const { updateDayBaseline } = require('./energy');
const {
  KWH_CATEGORIES, KWH_NAMES, WINDOW_MAX_FAILURES, applyHistoryFailure, applyHistoryResponse, knownCounters, missingCounters,
  nextHistoryRequest, normalizeHistory, reportProblems, withAvgFallback,
} = require('./history');
const { TEMPERATURE_SENSORS } = require('./flow');
const { checkHotWaterLow, trackHotWaterRun } = require('./hotwater');
const {
  FLAGS, READING_NAMES, SINGLE_METRIC, countersTimestamp, newestTimestamp, parseLatestMetrics, readMetrics, valueGroups,
} = require('./metrics');
const { Poller } = require('./poller');
const { LASTING_MS, NO_PROBLEMS, problem } = require('./problems');
const { versionedStore } = require('./store');
const { decodeReport } = require('./report');
const { formatDay, formatTime, localDay } = require('./time');

const MINUTE_MS = 60 * 1000;
/** Back-off after failed polls doubles the delay, up to this cap (an interval above it stays as it is). */
const MAX_BACKOFF_MS = 30 * MINUTE_MS;
const FAULT_POLL_MS = 60 * MINUTE_MS;
/** Until the first fault check succeeds, it is retried this soon (back-off doubles it), so the alarm is not unknown for an hour. */
const FAULT_RETRY_MS = 2 * MINUTE_MS;
/** A fault code fires again only after this many days without it (Itho logs a fault once per day it occurs). */
const FAULT_QUIET_DAYS = 14;
/** kWh history: one backfill year every 2 minutes, then an hourly check, so the daily refresh runs within an hour of 00:00 UTC. */
const HISTORY_BACKFILL_GAP_MS = 2 * MINUTE_MS;
const HISTORY_CHECK_MS = 60 * MINUTE_MS;
/** One failed poll keeps the device available; the second in a row marks it unavailable. */
const UNAVAILABLE_AFTER_FAILURES = 2;
/** A history that has not advanced for this long is a data problem (area history). */
const HISTORY_STALL_MS = 24 * 60 * MINUTE_MS;
const HISTORY_STALL = problem('history_stall');
/** Failures that are about the session, not about a backfill year: they never skip one. */
const SESSION_CODES = Object.freeze([CODES.LOGIN_EXPIRED, CODES.AUTH_REJECTED, CODES.CONFIG]);
/**
 * No new values from Itho for longer than this shows a warning while Itho
 * still answers, and is a data problem (area live) whether it answers or not.
 */
const STALE_WARNING_MS = 60 * MINUTE_MS;
const NO_NEW_VALUES = problem('no_new_values');
/** A fault log not checked for this long is a data problem (area faults). */
const FAULTS_UNCHECKED_MS = 6 * 60 * MINUTE_MS;
const FAULTS_UNCHECKED = problem('faults_unchecked');
/** The longest last-fault text: Itho's description is cut, the day stays. */
const LAST_FAULT_MAX_CHARS = 200;
/** The read-now Flow action answers within this long, whatever the poll does. */
const REFRESH_DEADLINE_MS = 2 * MINUTE_MS;
/** Capability ids renamed since the first public build: the new one takes the old one's last value. */
const RENAMED_CAPABILITIES = Object.freeze({ itho_scop: 'itho_efficiency' });
/** Setting ids renamed likewise: the value is carried over once (store key settingsRenamed). */
const RENAMED_SETTINGS = Object.freeze({ wp_low_threshold: 'water_pressure_low' });
/** The time of the newest values is written to the settings at most this often while values keep coming. */
const LATEST_WRITE_EVERY_MS = 60 * MINUTE_MS;
/** The newest values' time is stored at most this often, for the widgets after a restart: its age is then at most this much too high. */
const DATA_AT_WRITE_EVERY_MS = 15 * MINUTE_MS;
/** A tank temperature older than this fires no hot-water alert: it says nothing about the tank now. */
const HOT_WATER_MAX_AGE_MS = 60 * MINUTE_MS;
/** Every metric name in lib/contract.js, so the last time each gave a usable value is known. */
const CONTRACT_NAMES = Object.freeze([METRICS.values, METRICS.flags].flatMap((list) => Object.values(list).map((m) => m.name)));
/** Locale namespace of what the warning names (lib/metrics.js VALUE_GROUPS, plus history and faults). */
const VALUE_KEY = 'values.';
/** The history categories the efficiency estimate needs. */
const EFFICIENCY_CATEGORIES = Object.freeze(EFFICIENCY_INDICES.map((i) => KWH_CATEGORIES[i]));

const DEFAULT_SETTINGS = Object.freeze({
  hw_low_threshold: 40,
  hw_window_start: 17,
  hw_window_end: 22,
  water_pressure_low: DEFAULT_PRESSURE_LIMIT,
});

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Everything a heat pump device does, without the Homey SDK: drivers/wpu/
 * device.js passes an adapter with the device's SDK calls. Metrics arrive
 * from the app's shared poll (AppCore#pollMetrics) through onMetrics and
 * onMetricsError; the fault log and the kWh history are polled per device.
 *
 * adapter: {
 *   deviceId, getSettings(), getCapabilities(), hasCapability(id),
 *   addCapability(id), removeCapability(id),
 *   getCapabilityValue(id), setCapabilityValue(id, v), getStoreValue(k),
 *   setStoreValue(k, v), setAvailable(), setUnavailable(msg), setWarning(msg), unsetWarning(),
 *   trigger(cardId, tokens, state), t(key), language(), timeZone(), log(...), timers
 * }
 * The store keys and their versions are in lib/store.js.
 */
/** The last fault as `<description>, <day>`, at most LAST_FAULT_MAX_CHARS long. */
function lastFaultText(fault, language) {
  const day = `, ${formatDay(fault.date, language)}`;
  const room = LAST_FAULT_MAX_CHARS - day.length;
  const description = fault.description.length > room ? `${fault.description.slice(0, room - 1).trimEnd()}…` : fault.description;
  return `${description}${day}`;
}

class WpuController {
  constructor({
    adapter, client, isLoginExpired = () => false, requestMetrics = async () => {}, now = Date.now, problems = NO_PROBLEMS,
    deviceInfo = () => null,
  }) {
    this.adapter = adapter;
    /** `{ model, type, serial }` from the app's last device query (lib/core.js deviceInfo), or null. */
    this.deviceInfo = deviceInfo;
    this.client = client;
    /** Stopped (deleted, app stop, login paused): an answer still on its way changes nothing. */
    this._stopped = false;
    /** Itho data problems go to the app's lib/problems.js, under this heat pump's id as scope; none once stopped. */
    this.problems = {
      seen: (...args) => !this._stopped && problems.seen(...args),
      observe: (...args) => !this._stopped && problems.observe(...args),
      over: (...args) => !this._stopped && problems.over(...args),
    };
    this.isLoginExpired = isLoginExpired;
    this.requestMetrics = requestMetrics;
    this.now = now;
    this.store = versionedStore({
      get: (key) => adapter.getStoreValue(key),
      set: (key, value) => adapter.setStoreValue(key, value),
    });
    this._failures = 0;
    /** Why the last poll gave this heat pump no values; null after a good one. */
    this._pollError = null;
    this._settingsOverride = null;
    /** Since when this controller runs: the reference for the age checks before any data or fault check. */
    this._startedAt = now();
    /** When a repair resumed the polling: the time without a login is no stalled history. */
    this._resumedAt = 0;
    /** Goes up with each stop, so a resume that was overtaken by one starts nothing. */
    this._stops = 0;
    /** What was wrong with the last history answer, until one can be read again. */
    this._historyProblem = null;
    /** Itho's timestamp of the newest value seen since the app started (for the widgets and the status page). */
    this._dataAt = null;
    /** When the fault log was last checked successfully, since the app started. */
    this._faultsCheckedAt = null;
    /** metric name → 'missing' | 'invalid' | 'rejected', so each problem is logged once, not every poll. */
    this._metricIssues = new Map();
    /** metric name → when it last gave a usable value, since the app started. */
    this._acceptedAt = new Map();
    /** The metrics the last answer lacked. */
    this._lastMissing = [];
    /** History categories the last report check found missing or in another unit: left out, efficiency hidden. */
    this._unusable = [];
    /**
     * The device's one warning slot: stale data (null until known: a warning
     * outlives a restart), what stopped updating because Itho changed
     * something (missing live value groups, history, faults), and live value
     * groups whose values are unusable. The text shown is undefined until
     * written once.
     */
    this._warn = {
      stale: null, live: [], unusable: [], history: false, faults: false,
    };
    this._warningText = undefined;
    /** Counter categories already logged as served by Avg instead of Max. */
    this._avgLogged = new Set();
    /** Which report type served the counters in the last history step (for the diagnostics text). */
    this._counterSource = null;
    /** metric name → Itho's timestamp of its value in the last answer (for the diagnostics text). */
    this._valueTimes = null;
    this._faultsChecked = false;
    this._faultSummary = null;
    /** The heat pump group in the settings: updates run one after the other; when the newest-values time was last written. */
    this._details = Promise.resolve();
    this._latestWrittenAt = null;
    this.faultsPoller = new Poller({
      intervalMs: () => (this._faultsChecked ? FAULT_POLL_MS : FAULT_RETRY_MS),
      run: () => this.pollFaults(),
      maxBackoffMs: MAX_BACKOFF_MS,
      timers: adapter.timers,
    });
    this.historyPoller = new Poller({
      intervalMs: () => {
        const { backfill } = normalizeHistory(this.store.get('kwhHistory'));
        return backfill.done || backfill.empties > 0 ? HISTORY_CHECK_MS : HISTORY_BACKFILL_GAP_MS;
      },
      run: () => this.pollHistory(),
      maxBackoffMs: MAX_BACKOFF_MS,
      timers: adapter.timers,
    });
  }

  settings() {
    const s = { ...DEFAULT_SETTINGS, ...(this.adapter.getSettings() || {}), ...(this._settingsOverride || {}) };
    return {
      hw_low_threshold: clamp(s.hw_low_threshold, 20, 70, DEFAULT_SETTINGS.hw_low_threshold),
      hw_window_start: Math.trunc(clamp(s.hw_window_start, 0, 23, DEFAULT_SETTINGS.hw_window_start)),
      hw_window_end: Math.trunc(clamp(s.hw_window_end, 0, 24, DEFAULT_SETTINGS.hw_window_end)),
      water_pressure_low: clamp(s.water_pressure_low, PRESSURE_LIMIT_MIN, PRESSURE_LIMIT_MAX, DEFAULT_SETTINGS.water_pressure_low),
    };
  }

  /** A device or store update Homey refused: logged, and the poll goes on. */
  _logFailure(what) {
    return (err) => this.adapter.log(`Could not ${what}: ${err && err.message}`);
  }

  /** Localized message for an error from lib/ (codes map to `errors.<code>` in /locales). */
  message(err) {
    return userMessage(err, this.adapter.t);
  }

  async init() {
    this._seedAccepted();
    await this.migrateCapabilities();
    await this.migrateSettings();
    this.updateDetails();
    if (this.isLoginExpired()) {
      await this.adapter.setUnavailable(this.adapter.t('errors.login_expired')).catch(this._logFailure('mark the heat pump unavailable'));
      return;
    }
    this.start();
  }

  /**
   * A value the heat pump still shows came from its metric before the
   * restart: that metric counts as usable from now, so one that stays
   * missing is a problem an hour from now (lib/wpu.js _checkLive). The mode,
   * compressor and heater come from several flags: those reported before count.
   */
  _seedAccepted() {
    const now = this.now();
    for (const [capability, name] of Object.entries(SINGLE_METRIC)) {
      const value = this.adapter.getCapabilityValue(capability);
      if (value !== null && value !== undefined && !this._acceptedAt.has(name)) this._acceptedAt.set(name, now);
    }
    for (const name of this.store.get('flagsSeen') || []) if (!this._acceptedAt.has(name)) this._acceptedAt.set(name, now);
  }

  /** Bring a device paired with another app version to CAPABILITIES, so an update never needs re-pairing. */
  async migrateCapabilities() {
    const { adapter } = this;
    const wanted = new Set(CAPABILITIES);
    const carried = Object.entries(RENAMED_CAPABILITIES)
      .filter(([old]) => adapter.hasCapability(old))
      .map(([old, renamed]) => [renamed, adapter.getCapabilityValue(old)]);
    for (const capability of adapter.getCapabilities()) {
      if (wanted.has(capability)) continue;
      await adapter.removeCapability(capability)
        .then(() => adapter.log(`Removed capability ${capability}`))
        .catch((err) => adapter.log(`Could not remove ${capability}: ${err.message}`));
    }
    for (const capability of CAPABILITIES) {
      if (adapter.hasCapability(capability)) continue;
      await adapter.addCapability(capability)
        .then(() => adapter.log(`Added capability ${capability}`))
        .catch((err) => adapter.log(`Could not add ${capability}: ${err.message}`));
    }
    for (const [capability, value] of carried) {
      if (value !== null && value !== undefined) await this._setCapability(capability, value);
    }
  }

  /** A setting stored under its old id (RENAMED_SETTINGS) moves to the new id once. */
  async migrateSettings() {
    const { adapter } = this;
    if (this.store.get('settingsRenamed') || typeof adapter.setSettings !== 'function') return;
    const current = adapter.getSettings() || {};
    const moved = Object.fromEntries(Object.entries(RENAMED_SETTINGS)
      .filter(([old]) => current[old] !== undefined && current[old] !== null)
      .map(([old, renamed]) => [renamed, current[old]]));
    try {
      if (Object.keys(moved).length > 0) await adapter.setSettings(moved);
      await this.store.set('settingsRenamed', true);
    } catch (err) {
      adapter.log(`Could not carry over the renamed settings: ${err.message}`);
    }
  }

  /** The fault check runs at once (on add and at app start), so the alarm and last fault are known right away. */
  start(faultsDelayMs = 0, historyDelayMs = 60 * 1000) {
    this._stopped = false;
    this.faultsPoller.start(faultsDelayMs);
    this.historyPoller.start(historyDelayMs);
  }

  stop() {
    this._stopped = true;
    this._stops += 1;
    this.faultsPoller.stop();
    this.historyPoller.stop();
  }

  /** The login expired: stop polling until a repair. */
  async pauseForLogin() {
    this.stop();
    await this.adapter.setUnavailable(this.adapter.t('errors.login_expired')).catch(this._logFailure('mark the heat pump unavailable'));
  }

  /** A new login after an expiry: available again, polling resumes (metrics through the app's poll). */
  async resume() {
    this.stop();
    const stops = this._stops;
    this._failures = 0;
    this._pollError = null;
    // the time without a login is no data problem: every clock starts again
    const now = this.now();
    this._startedAt = now;
    this._resumedAt = now;
    this._faultsCheckedAt = null;
    for (const name of this._acceptedAt.keys()) this._acceptedAt.set(name, now);
    await this.adapter.setAvailable().catch(this._logFailure('mark the heat pump available'));
    if (this._stops !== stops) return; // deleted meanwhile
    this.start(5000, 30 * 1000);
  }

  onSettings(newSettings) {
    this._settingsOverride = { ...newSettings };
  }

  /** The `refresh` action: poll now; rejects with a localized message. */
  async refreshNow() {
    if (this.isLoginExpired()) throw new Error(this.adapter.t('errors.login_expired'));
    const { timers } = this.adapter;
    let timer = null;
    const deadline = new Promise((resolve, reject) => {
      timer = timers.setTimeout(() => reject(new IthoError(CODES.NETWORK, 'the poll did not finish in time', { transient: true })), REFRESH_DEADLINE_MS);
    });
    try {
      await Promise.race([this.requestMetrics(), deadline]);
      // Itho answered, but without values for this heat pump
      if (this._pollError) throw this._pollError;
    } catch (err) {
      throw new Error(this.message(err));
    } finally {
      timers.clearTimeout(timer);
    }
  }

  async _onPollError(err, what) {
    // the login and the configuration are the app's, which records their problems itself
    if (err && err.problem && !['login', 'config'].includes(err.problem.area)) {
      // an answer in a shape the app does not know: Itho changed something
      this.problems.seen(this.adapter.deviceId, err.problem.area, err.problem.what);
      if (what === 'history') this._historyProblem = err.problem.what;
      if (what !== 'metrics') await this._setWarn(what, true);
    }
    if (err && err.code === CODES.LOGIN_EXPIRED) {
      await this.pauseForLogin();
      return;
    }
    if (what !== 'metrics') {
      this.adapter.log(`${what === 'faults' ? 'Fault log' : 'kWh history'} poll failed: ${err && err.message}`);
      return;
    }
    this._checkAges();
    this._failures += 1;
    this._pollError = err;
    this.adapter.log(`Poll failed (${this._failures} in a row): ${err && err.message}`);
    if (this._failures >= UNAVAILABLE_AFTER_FAILURES) {
      await this.adapter.setUnavailable(this.message(err)).catch(this._logFailure('mark the heat pump unavailable'));
    }
  }

  /** A failed shared metrics poll. */
  onMetricsError(err) {
    return this._onPollError(err, 'metrics');
  }

  /** The shared latestmetrics answer: this device's part is validated and applied. */
  async onMetrics(json) {
    if (this._stopped) return;
    let metrics;
    try {
      metrics = parseLatestMetrics(json, this.adapter.deviceId);
    } catch (err) {
      await this._onPollError(err, 'metrics');
      return;
    }
    this._failures = 0;
    this._pollError = null;
    const newest = newestTimestamp(metrics, this.now());
    if (newest !== null && (this._dataAt === null || newest > this._dataAt)) this._dataAt = newest;
    if (this._dataAt !== null && this._dataAt - (this.store.get('dataAt') || 0) >= DATA_AT_WRITE_EVERY_MS) {
      await this.store.set('dataAt', this._dataAt).catch(this._logFailure('store the time of the newest values'));
    }
    this._valueTimes = Object.fromEntries(CONTRACT_NAMES
      .filter((name) => metrics.has(name) && Number.isFinite(metrics.get(name).timeStamp))
      .map((name) => [name, metrics.get(name).timeStamp]));
    await this.adapter.setAvailable().catch(this._logFailure('mark the heat pump available'));
    if (this._stopped) return;
    const { values, reading } = await this.applyMetrics(metrics);
    if (this._stopped) return;
    await this._trackForWidgets(metrics, values);
    if (this._stopped) return;
    await this._checkLive(metrics, reading);
    if (this._stopped) return;
    const dataAt = newestTimestamp(metrics, this.now());
    // a warning while Itho's newest data is over an hour old; cleared by fresh data
    if (dataAt !== null) await this._setWarn('stale', this.now() - dataAt > STALE_WARNING_MS);
    this._checkAges();
    this.updateDetails();
  }

  /** The app's device query brought Itho's details again. */
  onDeviceInfo() {
    this.updateDetails();
  }

  /**
   * The heat pump group in the settings, from what the app holds: Itho's
   * details (when a device query ran since the start; the settings keep the
   * last ones), the first day of the history, the newest values' time and
   * the history's size. Only what changed is written, the time alone at
   * most once an hour. It runs beside the caller and a failure only logs:
   * it never holds up a poll or a trigger.
   */
  updateDetails() {
    this._details = this._details
      .then(() => this._writeDetails())
      .catch(this._logFailure('update the heat pump details in its settings'));
  }

  /** Resolves once the updates of the heat pump group asked so far are done. */
  whenDetailsWritten() {
    return this._details;
  }

  _detailValues() {
    const { adapter } = this;
    const language = typeof adapter.language === 'function' ? adapter.language() : 'en';
    const out = {};
    const info = this.deviceInfo();
    if (info) {
      if (info.model) out.info_model = info.model;
      if (info.type) out.info_type = info.type;
      if (info.serial) out.info_serial = info.serial;
    }
    const history = normalizeHistory(this.store.get('kwhHistory'));
    const days = Object.keys(history.days).sort();
    if (!history.backfill.done) out.info_since = adapter.t('info.fetching');
    else if (days.length > 0) out.info_since = formatDay(days[0], language);
    out.info_history = adapter.t(history.backfill.done ? 'info.history_done' : 'info.history_busy').replace('{days}', String(days.length));
    if (this._dataAt !== null) out.info_latest = formatTime(this._dataAt, adapter.timeZone(), language);
    return out;
  }

  async _writeDetails() {
    const { adapter } = this;
    if (typeof adapter.setSettings !== 'function') return;
    const current = adapter.getSettings() || {};
    const changed = Object.fromEntries(Object.entries(this._detailValues()).filter(([key, value]) => current[key] !== value));
    const keys = Object.keys(changed);
    if (keys.length === 0) return;
    const now = this.now();
    const latestOnly = keys.length === 1 && keys[0] === 'info_latest';
    if (latestOnly && this._latestWrittenAt !== null && now - this._latestWrittenAt < LATEST_WRITE_EVERY_MS) return;
    await adapter.setSettings(changed);
    if ('info_latest' in changed) this._latestWrittenAt = now;
  }

  /** Since when no new values came, when that is over an hour; else null. */
  _noNewValuesSince() {
    const since = Math.max(this._startedAt, this._dataAt ?? 0);
    return this.now() - since > STALE_WARNING_MS ? since : null;
  }

  /**
   * Data problems that need no answer from Itho to be noticed: no new values
   * for over an hour, and a fault log not checked for 6 hours. They run on
   * every metrics poll, failed or not, and end with new values or a fault
   * check. A heat pump waiting for a repaired login has its own notice.
   */
  _checkAges() {
    if (this.isLoginExpired()) return;
    const { deviceId } = this.adapter;
    const noNewSince = this._noNewValuesSince();
    if (noNewSince !== null) this.problems.seen(deviceId, 'live', NO_NEW_VALUES, noNewSince);
    const checked = this._faultsCheckedAt === null ? this._startedAt : this._faultsCheckedAt;
    if (this.now() - checked >= FAULTS_UNCHECKED_MS) this.problems.seen(deviceId, 'faults', FAULTS_UNCHECKED, checked);
  }

  /**
   * A metric that gave a usable value since the app started and has not for
   * an hour is a data problem (area live, since its last usable value), and
   * the warning names its value group: a missing metric as Itho changing
   * something, an unusable value neutrally (a broken sensor sends one too).
   * The capability keeps its last value. No new values for over an hour is
   * a problem of the same area (_checkAges).
   * A metric the model never reported is not a problem (README: models that
   * do not report a value), and neither is an exact 0 of a counter: it
   * restarted. A counter that stays below its last value is one.
   */
  async _checkLive(metrics, { missing, invalid, rejected }) {
    const now = this.now();
    const failing = new Map([
      ...missing.map((name) => [name, 'metric_missing']),
      ...invalid.filter((name) => metrics.get(name).value !== 0 || READING_NAMES.includes(name)).map((name) => [name, 'metric_unusable']),
      ...rejected.map((name) => [name, 'metric_unusable']),
    ]);
    for (const name of CONTRACT_NAMES) if (metrics.has(name) && !failing.has(name)) this._acceptedAt.set(name, now);
    const lasting = [...failing].filter(([name]) => this._acceptedAt.has(name) && now - this._acceptedAt.get(name) >= LASTING_MS);
    const whats = lasting.map(([name, why]) => problem(why, { name }));
    lasting.forEach(([name], i) => this.problems.seen(this.adapter.deviceId, 'live', whats[i], this._acceptedAt.get(name)));
    const noNewSince = this._noNewValuesSince();
    if (noNewSince !== null) {
      this.problems.seen(this.adapter.deviceId, 'live', NO_NEW_VALUES, noNewSince);
      whats.push(NO_NEW_VALUES);
    }
    this.problems.observe(this.adapter.deviceId, 'live', whats);
    const named = (why) => valueGroups(lasting.filter(([, w]) => w === why).map(([name]) => name));
    await this._setWarn('live', named('metric_missing'));
    await this._setWarn('unusable', named('metric_unusable'));
  }

  /** Update one part of the warning slot; the heat pump's warning is rewritten only when its text changes. */
  async _setWarn(key, value) {
    if (sameJson(this._warn[key], value)) return;
    this._warn[key] = value;
    const { adapter } = this;
    const w = this._warn;
    const groups = [...w.live, ...(w.history ? ['history'] : []), ...(w.faults ? ['faults'] : [])];
    const names = (list) => list.map((g) => adapter.t(VALUE_KEY + g)).join(', ');
    const parts = [];
    if (w.stale) parts.push(adapter.t('warnings.stale'));
    if (groups.length > 0) parts.push(adapter.t('warnings.changed').replace('{values}', names(groups)));
    if (w.unusable.length > 0) parts.push(adapter.t('warnings.unusable').replace('{values}', names(w.unusable)));
    const text = parts.length > 0 ? parts.join(' ') : null;
    if (text === this._warningText) return;
    this._warningText = text;
    await (text ? adapter.setWarning(text) : adapter.unsetWarning()).catch(this._logFailure('update the warning'));
  }

  /** What the widgets need beyond capability values: data age, kWh at the start of the day, hot-water runs. */
  async _trackForWidgets(metrics, values) {
    const { adapter } = this;
    const counters = COUNTER_CAPABILITIES.map((c) => (typeof values[c] === 'number' ? values[c] : null));
    if (counters.some((v) => v !== null)) {
      const previous = this.store.get('kwhBaseline');
      const next = updateDayBaseline(previous, {
        nowMs: this.now(), timeZone: adapter.timeZone(), counters, dataAtMs: countersTimestamp(metrics),
      });
      if (!sameJson(previous, next)) await this.store.set('kwhBaseline', next).catch(this._logFailure('store the energy baseline'));
    }

    if (values.itho_mode !== undefined) {
      const dhw = metrics.get(FLAGS.dhw.name);
      const atMs = dhw && Number.isFinite(dhw.timeStamp) ? dhw.timeStamp : this.now();
      const previous = this.store.get('hwRun');
      const next = trackHotWaterRun(previous, { mode: values.itho_mode, atMs });
      if (!sameJson(previous, next)) await this.store.set('hwRun', next).catch(this._logFailure('store the hot water run'));
    }
  }

  /**
   * One kWh history step: a backfill year, or the daily refresh of the last
   * days. The counters are asked as Max per day (logTypeId=3); a counter
   * category the Max answer lacks is asked again as Avg (logTypeId=2) and
   * taken from there (lib/history.js), unless this heat pump never reported it.
   */
  async pollHistory() {
    const { adapter } = this;
    const history = this.store.get('kwhHistory');
    const request = nextHistoryRequest(history, this.now());
    if (!request) return;
    const range = { start: request.start, takeMinutes: request.takeMinutes };
    const known = knownCounters(history);
    let decoded;
    let fellBack = [];
    try {
      decoded = decodeReport(await this.client.report(adapter.deviceId, { ...range, logTypeId: LOG_TYPE.MAX }), { categories: KWH_CATEGORIES });
      if (this._stopped) return;
      const missing = missingCounters(decoded).filter((category) => known.length === 0 || known.includes(category));
      if (missing.length > 0) {
        const avg = decodeReport(await this.client.report(adapter.deviceId, { ...range, logTypeId: LOG_TYPE.AVG }), { categories: KWH_CATEGORIES });
        if (this._stopped) return;
        ({ decoded, fellBack } = withAvgFallback(decoded, avg, missing));
      }
    } catch (err) {
      if (this._stopped) return;
      await this._onPollError(err, 'history');
      await this._historyFailed(history, request, err);
      throw err;
    }
    for (const category of fellBack) {
      if (this._avgLogged.has(category)) continue;
      this._avgLogged.add(category);
      adapter.log(`Warning: the Max report (logTypeId=${LOG_TYPE.MAX}) has no series for kWh category ${category} `
        + `(${KWH_NAMES[category]}); using logTypeId=${LOG_TYPE.AVG} (Avg) for it`);
    }
    // Checked on the window that ends today and on refreshes: an older year may predate a counter.
    if (this._historyProblem) {
      this.problems.over(adapter.deviceId, 'history', this._historyProblem);
      this._historyProblem = null;
      await this._setWarn('history', this._unusable.length > 0);
    }
    const checked = request.kind === 'refresh' || normalizeHistory(history).backfill.windows === 0;
    if (checked) {
      const { problems, unusable } = reportProblems(decoded, known);
      this.problems.observe(adapter.deviceId, 'history', problems);
      this._unusable = unusable;
      await this._setWarn('history', problems.length > 0);
    }
    const unusable = this._unusable;
    const { history: next, points } = applyHistoryResponse(history, request, decoded.filter((s) => !unusable.includes(s.category)), this.now());
    try {
      await this.store.set('kwhHistory', next);
    } catch (err) {
      adapter.log(`Could not store the kWh history: ${err.message}`);
      throw err;
    }
    this.problems.over(adapter.deviceId, 'history', HISTORY_STALL);
    this.updateDetails();
    // Empty until the history spans 30 days; a value that becomes unknown later (a counter reset) is kept.
    // Hidden while a category it needs is unusable: no number beats a wrong one.
    const scop = scop12(next.days);
    if (unusable.some((c) => EFFICIENCY_CATEGORIES.includes(c))) await this._setCapability('itho_efficiency', null);
    else if (scop) await this._setCapability('itho_efficiency', scop.value);
    const sources = fellBack.length === 0
      ? `counters from logTypeId=${LOG_TYPE.MAX} (Max)`
      : `counters from logTypeId=${LOG_TYPE.MAX} (Max), ${fellBack.map((c) => KWH_NAMES[c]).join(', ')} from logTypeId=${LOG_TYPE.AVG} (Avg)`;
    this._counterSource = sources;
    adapter.log(`kWh history ${request.kind} from ${new Date(request.start).toISOString().slice(0, 10)}: ${points} day(s); ${sources}`
      + `${request.kind === 'backfill' && next.backfill.done ? '; backfill complete' : ''}`);
  }

  /** Count a failed history step; a year that keeps failing is skipped, and a day without progress is a problem. */
  async _historyFailed(history, request, err) {
    const { adapter } = this;
    const now = this.now();
    const { history: next, skipped } = applyHistoryFailure(history, request, now, {
      counts: !SESSION_CODES.includes(err && err.code),
      // the live values fail too: Itho or the network is down, not this year's request too heavy
      outage: this._failures > 0,
    });
    await this.store.set('kwhHistory', next).catch((e) => adapter.log(`Could not store the kWh history: ${e.message}`));
    if (skipped) {
      const day = (ms) => new Date(ms).toISOString().slice(0, 10);
      adapter.log(`kWh history: skipped the backfill year ${day(request.start)} to ${day(request.start + request.takeMinutes * 60 * 1000)} `
        + `after ${WINDOW_MAX_FAILURES} failed requests`);
    }
    const since = Math.max(next.failingSince, this._resumedAt);
    if (now - since >= HISTORY_STALL_MS) this.problems.seen(adapter.deviceId, 'history', HISTORY_STALL, since);
  }

  /** When the values shown were current: since the start, or as stored before it. */
  _shownDataAt() {
    return this._dataAt === null ? this.store.get('dataAt') : this._dataAt;
  }

  /** This heat pump's part of the status page (lib/status.js). */
  status() {
    const history = normalizeHistory(this.store.get('kwhHistory'));
    const scop = this.adapter.getCapabilityValue('itho_efficiency');
    return {
      dataAt: this._shownDataAt(),
      historyDays: Object.keys(history.days).length,
      backfillDone: history.backfill.done,
      counterSource: this._counterSource,
      valueTimes: this._valueTimes,
      scop: typeof scop === 'number' && Number.isFinite(scop) ? scop : null,
    };
  }

  /** Plain data for the widgets (lib/widgets.js). */
  snapshot() {
    const { adapter } = this;
    const values = {};
    for (const capability of CAPABILITIES) {
      // a counter that went backwards: what is shown is the old, higher one, which today's use cannot be counted from
      const rejected = COUNTER_CAPABILITIES.includes(capability) && this._metricIssues.get(SINGLE_METRIC[capability]) === 'rejected';
      values[capability] = rejected ? null : adapter.getCapabilityValue(capability);
    }
    return {
      values,
      settings: this.settings(),
      dataAt: this._shownDataAt(),
      kwhHistory: this.store.get('kwhHistory'),
      kwhBaseline: this.store.get('kwhBaseline'),
      hwRun: this.store.get('hwRun'),
      timeZone: adapter.timeZone(),
      loginExpired: this.isLoginExpired(),
    };
  }

  /** Log each metric problem once, when it starts; a metric that is fine again is forgotten. */
  _noteMetricIssues({ missing, invalid, rejected }) {
    const now = new Map();
    for (const name of missing) now.set(name, 'missing');
    for (const name of invalid) now.set(name, 'invalid');
    for (const name of rejected) now.set(name, 'rejected');
    for (const [name, kind] of now) {
      if (this._metricIssues.get(name) === kind) continue;
      const why = { missing: 'is not reported', invalid: 'has an unusable value', rejected: 'went backwards' }[kind];
      this.adapter.log(`Metric ${name} ${why}; its capability keeps its last value`);
    }
    this._metricIssues = now;
  }

  async _setCapability(capability, value) {
    const { adapter } = this;
    if (!adapter.hasCapability(capability) || adapter.getCapabilityValue(capability) === value) return;
    await adapter.setCapabilityValue(capability, value)
      .catch((err) => adapter.log(`Could not set ${capability}: ${err.message}`));
  }

  /** Validate and apply one latestmetrics answer, fire the change triggers; returns `{ values, reading }`. */
  async applyMetrics(metrics) {
    const { adapter } = this;
    const before = Object.fromEntries(CAPABILITIES.map((c) => [c, adapter.getCapabilityValue(c)]));
    const heaterBefore = this.store.get('heater');
    const flagsSeen = this.store.get('flagsSeen') || [];
    const reading = readMetrics(metrics, {
      ...before, heater: heaterBefore, flagsSeen, missing: this._lastMissing,
    });
    this._lastMissing = reading.missing;
    if (reading.flagsSeen.length > flagsSeen.length) await this._save('flagsSeen', reading.flagsSeen);
    this._noteMetricIssues(reading);
    const { values } = reading;
    const previous = {
      mode: adapter.getCapabilityValue('itho_mode'),
      compressor: adapter.getCapabilityValue('itho_compressor'),
      tankTop: adapter.getCapabilityValue('measure_temperature.tank_top'),
      temperatures: Object.fromEntries(Object.values(TEMPERATURE_SENSORS).map((c) => [c, adapter.getCapabilityValue(c)])),
    };

    for (const [capability, value] of Object.entries(values)) await this._setCapability(capability, value);

    // Change triggers need a known previous value, so a first poll never fires them.
    const triggers = [];
    const mode = values.itho_mode;
    if (mode !== undefined && typeof previous.mode === 'string' && previous.mode !== mode) {
      triggers.push(['mode_changed', { mode: adapter.t(`mode.${mode}`) }, { mode }]);
    }
    const running = values.itho_compressor;
    if (running !== undefined && typeof previous.compressor === 'boolean' && previous.compressor !== running) {
      triggers.push(['compressor_changed', { running }, { running }]);
    }
    for (const [sensor, capability] of Object.entries(TEMPERATURE_SENSORS)) {
      const value = values[capability];
      const before = previous.temperatures[capability];
      if (value !== undefined && typeof before === 'number' && before !== value) {
        triggers.push(['temperature_changed', { temperature: value }, { sensor }]);
      }
    }
    const tankTop = values['measure_temperature.tank_top'];
    if (tankTop !== undefined && typeof previous.tankTop === 'number' && previous.tankTop !== tankTop) {
      triggers.push(['tank_top_below', { temperature: tankTop }, { previous: previous.tankTop, current: tankTop }]);
    }
    await this._fire(triggers);
    // The alerts keep their state in the store, written before they fire so a restart neither repeats nor re-arms
    // one. A failed write is logged and the alert fires anyway; one alert failing never stops another.
    await this._alert('water pressure', () => this._pressureAlert(values.itho_water_pressure));
    await this._alert('backup heater', () => this._heaterAlert(heaterBefore, reading.heater));
    const tank = metrics.get(SINGLE_METRIC['measure_temperature.tank_top']);
    const tankIsOld = Boolean(tank) && Number.isFinite(tank.timeStamp) && this.now() - tank.timeStamp > HOT_WATER_MAX_AGE_MS;
    await this._alert('hot water', () => this._hotWaterAlert(tankIsOld ? undefined : tankTop));
    return { values, reading };
  }

  async _fire(triggers) {
    const { adapter } = this;
    for (const [card, tokens, state] of triggers) {
      try {
        await adapter.trigger(card, tokens, state);
      } catch (err) {
        adapter.log(`Trigger ${card} failed: ${err.message}`);
      }
    }
  }

  async _alert(name, check) {
    try {
      await this._fire(await check());
    } catch (err) {
      this.adapter.log(`The ${name} check failed: ${err.message}`);
    }
  }

  /** Store an alert's state; a failure is logged, not thrown. */
  async _save(key, value) {
    try {
      await this.store.set(key, value);
    } catch (err) {
      this.adapter.log(`Could not store ${key}: ${err.message}`);
    }
  }

  async _pressureAlert(pressure) {
    if (pressure === undefined) return [];
    const limit = this.settings().water_pressure_low;
    const stored = this.store.get('pressureLow');
    const check = checkPressureLow({ pressure, limit, state: stored });
    if (!sameJson(stored, check.state)) await this._save('pressureLow', check.state);
    if (!check.fire) return [];
    this.adapter.log(`Water pressure ${pressure} bar is below the limit of ${limit} bar`);
    return [['water_pressure_low', { pressure }, {}]];
  }

  async _heaterAlert(before, now) {
    const heater = detectHeaterStarts(before, now);
    if (!sameJson(before, heater.state)) await this._save('heater', heater.state);
    return heater.started.map((circuit) => {
      this.adapter.log(`Backup heater started for ${circuit === 'hot_water' ? 'hot water' : 'heating'}`);
      return ['backup_heater_started', { circuit: this.adapter.t(`mode.${circuit}`) }, { circuit }];
    });
  }

  async _hotWaterAlert(tankTop) {
    if (tankTop === undefined) return [];
    const s = this.settings();
    const check = checkHotWaterLow({
      nowMs: this.now(),
      timeZone: this.adapter.timeZone(),
      tankTop,
      threshold: s.hw_low_threshold,
      windowStart: s.hw_window_start,
      windowEnd: s.hw_window_end,
      lastFiredDay: this.store.get('hwLowDay'),
    });
    if (!check.fire) return [];
    await this._save('hwLowDay', check.day);
    return [['hot_water_low', { temperature: tankTop }, {}]];
  }

  /** What is known of the fault log. When Homey cannot store it nothing fires: the next check tries again. */
  async _saveFaults(seen) {
    try {
      await this.store.set('faults', seen);
    } catch (err) {
      this.adapter.log(`Could not store the fault log: ${err.message}`);
      throw err;
    }
  }

  async pollFaults() {
    const { adapter } = this;
    const timeZone = adapter.timeZone();
    let faults;
    let problems;
    let unreadable;
    try {
      const json = await this.client.errorNotifications(adapter.deviceId);
      if (this._stopped) return;
      faults = parseFaults(json, timeZone);
      problems = faultLogProblems(json);
      unreadable = faultLogUnreadable(json);
    } catch (err) {
      if (this._stopped) return;
      await this._onPollError(err, 'faults');
      throw err;
    }
    this.problems.observe(adapter.deviceId, 'faults', problems);
    await this._setWarn('faults', problems.length > 0);

    const language = typeof adapter.language === 'function' ? adapter.language() : 'en';
    const stored = this.store.get('faults');
    const today = localDay(this.now(), timeZone);
    // Itho changed the whole log, or sends an empty one where there were faults: the last fault stays, nothing
    // old fires as new, and the alarm lasts as long as the days already known say
    if ((unreadable || faults.length === 0) && stored && stored.codes && Object.keys(stored.codes).length > 0) {
      this._faultsChecked = true;
      this._faultsCheckedAt = this.now();
      await this._setCapability('alarm_generic', hasRecentFault(Object.values(stored.codes).map((day) => ({ days: [day] })), today));
      return;
    }
    if (!stored || typeof stored !== 'object' || !stored.codes) {
      // First successful fetch after pairing: remember the whole history, fire nothing.
      await this._saveFaults(seedSeen(faults, today));
      adapter.log(`Fault log seeded with ${faults.length} fault code(s); old faults do not fire`);
    } else {
      const { events, seen } = detectNewFaults(faults, stored, FAULT_QUIET_DAYS, today);
      // Persist before firing, so a crash or restart never fires the same fault twice.
      if (!sameJson(stored, seen)) await this._saveFaults(seen);
      for (const event of events) {
        adapter.log(`Fault logged: code ${event.code === null ? '?' : event.code} on ${event.date}`);
        await adapter.trigger('fault_logged', {
          code: event.code === null ? 0 : event.code,
          description: event.description,
          // the same localized date as the last-fault capability
          date: formatDay(event.date, language),
        }, {}).catch((err) => adapter.log(`Trigger fault_logged failed: ${err.message}`));
      }
    }

    this._faultsChecked = true;
    this._faultsCheckedAt = this.now();
    const alarm = hasRecentFault(faults, today);
    await this._setCapability('alarm_generic', alarm);
    const latest = latestFault(faults);
    await this._setCapability('itho_last_fault', latest ? lastFaultText(latest, language) : adapter.t('fault.none'));
    const summary = `${faults.length} fault code(s) in Itho's log, newest ${latest ? latest.date : 'none'}, alarm ${alarm ? 'on' : 'off'}`;
    if (summary !== this._faultSummary) adapter.log(`Fault check: ${summary}`);
    this._faultSummary = summary;
  }
}

module.exports = { WpuController };
