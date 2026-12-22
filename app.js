'use strict';

const Homey = require('homey');
const { AppCore } = require('./lib/core');
const { httpsTransport } = require('./lib/http');
const { statusReport } = require('./lib/status');
const { WIDGETS, widgetPayload } = require('./lib/widgets');

/** The app's part of the status report before onInit created the AppCore. */
const NOT_STARTED = Object.freeze({
  account: null, login: 'none', expiresAt: null, nextRenewalAt: null, nextLoginAt: null, problems: [], events: [],
});

/** Thin SDK wiring; the logic lives in lib/core.js. */
class IthoMonitoringApp extends Homey.App {
  /**
   * The AppCore once onInit created it, or onInit's error when the start
   * failed. Devices and pairing await it: the SDK documents no order between
   * the app's and a device's onInit.
   */
  get ready() {
    return this._readyState().promise;
  }

  _readyState() {
    if (!this._readyBox) {
      const box = {};
      box.promise = new Promise((resolve, reject) => {
        box.resolve = resolve;
        box.reject = reject;
      });
      // onInit reports a failed start itself; whoever awaits ready gets the error too
      box.promise.catch(() => {});
      this._readyBox = box;
    }
    return this._readyBox;
  }

  async onInit() {
    try {
      this._init();
    } catch (err) {
      this._readyState().reject(err);
      throw err;
    }
    this._readyState().resolve(this.core);
    await this.core.start();
  }

  _init() {
    this.timeZone = 'UTC';
    this._readTimeZone();
    this.homey.clock.on('timezoneChange', () => this._readTimeZone());

    this.core = new AppCore({
      settings: {
        get: (key) => this.homey.settings.get(key),
        set: (key, value) => this.homey.settings.set(key, value),
      },
      transport: httpsTransport(),
      t: (key) => this.homey.__(key),
      log: (...args) => this.log(...args),
      timers: {
        setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
        clearTimeout: (t) => this.homey.clearTimeout(t),
        setInterval: (fn, ms) => this.homey.setInterval(fn, ms),
        clearInterval: (t) => this.homey.clearInterval(t),
      },
    });

    const loginExpiredCard = this.homey.flow.getTriggerCard('login_expired');
    // Fires once per expiry: the Flow card, one timeline notification, and every device unavailable.
    this.core.on('login_expired', () => {
      loginExpiredCard.trigger({}).catch((err) => this.error(this.core.redact(err.message)));
      this.homey.notifications.createNotification({ excerpt: this.homey.__('notifications.login_expired') })
        .catch((err) => this.error(`Notification failed: ${err.message}`));
      this._eachDevice((device) => device.onLoginExpired());
    });
    this.core.on('session_replaced', () => this._eachDevice((device) => device.onSessionReplaced()));

    // Itho serves data the app does not expect, for an hour now (lib/problems.js): once per problem.
    const dataProblemCard = this.homey.flow.getTriggerCard('data_problem');
    this.core.on('data_problem', (what, scope) => {
      dataProblemCard.trigger({ what: this._named(what, scope) }).catch((err) => this.error(this.core.redact(err.message)));
    });

    for (const id of WIDGETS) {
      this.homey.dashboards.getWidget(id)
        .registerSettingAutocompleteListener('device', async (query) => this._deviceChoices(query));
    }
  }

  /** The heat pumps; empty while the driver is not ready yet (during app start). */
  _devices() {
    try {
      return this.homey.drivers.getDriver('wpu').getDevices();
    } catch {
      return [];
    }
  }

  /** With several heat pumps, the name of the one a problem is about goes in front. */
  _named(text, scope) {
    const devices = this._devices();
    const device = devices.length > 1 && devices.find((d) => d.getData().id === scope);
    return device ? `${device.getName()}: ${text}` : text;
  }

  _deviceChoices(query) {
    const q = String(query || '').toLowerCase();
    return this._devices()
      .map((device) => ({ name: device.getName(), id: device.getData().id }))
      .filter((choice) => choice.name.toLowerCase().includes(q));
  }

  /** Data for a dashboard widget (widgets/<id>/api.js). Reads what the app holds; never calls Itho. */
  async widgetData(widget, query = {}) {
    const devices = this._devices();
    const device = devices.find((d) => d.getData().id === query.device) || (!query.device && devices.length === 1 ? devices[0] : null);
    if (!device || typeof device.widgetSnapshot !== 'function') return { error: devices.length ? 'pick_device' : 'no_device' };
    const snapshot = device.widgetSnapshot();
    if (!snapshot) return { error: 'starting' };
    return widgetPayload(widget, snapshot, { period: query.period, nowMs: Date.now() });
  }

  /** The settings page's status (api.js GET /status): masked and redacted, never a secret; also before the app started. */
  statusReport() {
    const heatPumps = this._devices()
      .filter((device) => typeof device.statusSnapshot === 'function')
      .map((device) => device.statusSnapshot())
      .filter(Boolean);
    const { core } = this;
    const status = core ? core.status() : NOT_STARTED;
    return statusReport({
      app: { ...status, problems: status.problems.map((p) => ({ ...p, text: this._named(p.text, p.scope) })) },
      heatPumps,
      nowMs: Date.now(),
      timeZone: this.timeZone || 'UTC',
      language: this.homey.i18n.getLanguage(),
      version: this.homey.manifest.version,
      redact: (text) => (core ? core.redact(text) : text),
    });
  }

  async onUninit() {
    if (this.core) this.core.stop();
  }

  /** Homey's time zone, read at start and on the clock's timezoneChange event. */
  _readTimeZone() {
    try {
      const tz = this.homey.clock.getTimezone();
      if (typeof tz === 'string' && tz) this.timeZone = tz;
    } catch {
      this.error('Could not read the time zone');
    }
  }

  _eachDevice(fn) {
    for (const device of this._devices()) {
      Promise.resolve()
        .then(() => fn(device))
        .catch((err) => this.error(this.core.redact(err.message)));
    }
  }
}

module.exports = IthoMonitoringApp;
