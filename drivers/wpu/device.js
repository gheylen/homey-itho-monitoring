'use strict';

const Homey = require('homey');
const { WpuController } = require('../../lib/wpu');

/** Thin SDK wiring: an adapter over this device for lib/wpu.js. */
class WpuDevice extends Homey.Device {
  async onInit() {
    let core;
    try {
      core = await this.homey.app.ready;
    } catch (err) {
      this.error(`The app did not start: ${err.message}`);
      await this.setUnavailable(this.homey.__('errors.not_ready')).catch((e) => this.error(`Could not mark the heat pump unavailable: ${e.message}`));
      return;
    }
    // a heat pump just paired brings the login it was found with
    core.adopt(this.getData().id);
    const log = core.wrapLog((...args) => this.log(...args));
    this.controller = new WpuController({
      client: core.client,
      problems: core.problems,
      isLoginExpired: () => core.loginExpired,
      requestMetrics: () => core.refreshMetrics(),
      deviceInfo: () => core.deviceInfo(this.getData().id),
      adapter: {
        deviceId: this.getData().id,
        getSettings: () => this.getSettings(),
        // the heat pump group; the SDK documents that setSettings does not call onSettings
        setSettings: (settings) => this.setSettings(settings),
        getCapabilities: () => this.getCapabilities(),
        hasCapability: (id) => this.hasCapability(id),
        addCapability: (id) => this.addCapability(id),
        removeCapability: (id) => this.removeCapability(id),
        getCapabilityValue: (id) => (this.hasCapability(id) ? this.getCapabilityValue(id) : null),
        setCapabilityValue: (id, value) => this.setCapabilityValue(id, value),
        getStoreValue: (key) => this.getStoreValue(key),
        setStoreValue: (key, value) => this.setStoreValue(key, value),
        setAvailable: () => this.setAvailable(),
        setUnavailable: (message) => this.setUnavailable(message),
        setWarning: (message) => this.setWarning(message),
        unsetWarning: () => this.unsetWarning(),
        trigger: (cardId, tokens, state) => this.homey.flow.getDeviceTriggerCard(cardId).trigger(this, tokens, state),
        t: (key) => this.homey.__(key),
        language: () => this.homey.i18n.getLanguage(),
        timeZone: () => this.homey.app.timeZone,
        log,
        timers: {
          setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
          clearTimeout: (t) => this.homey.clearTimeout(t),
        },
      },
    });
    await this.controller.init();
    // deleted or stopped while it started
    if (this._gone) {
      this.controller.stop();
      return;
    }
    core.attach(this.getData().id, this.controller);
  }

  async onLoginExpired() {
    if (this.controller) await this.controller.pauseForLogin();
  }

  async onSessionReplaced() {
    if (this.controller) await this.controller.resume();
  }

  async refresh() {
    if (!this.controller) throw new Error(this.homey.__('errors.not_ready'));
    return this.controller.refreshNow();
  }

  /** Plain data for the dashboard widgets. */
  widgetSnapshot() {
    if (!this.controller) return null;
    return { ...this.controller.snapshot(), name: this.getName(), available: this.getAvailable() };
  }

  /** This heat pump on the app's status page. */
  statusSnapshot() {
    if (!this.controller) return null;
    return { ...this.controller.status(), name: this.getName(), available: this.getAvailable() };
  }

  async onSettings({ newSettings }) {
    if (this.controller) this.controller.onSettings(newSettings);
  }

  async onUninit() {
    this._gone = true;
    if (this.controller) this.controller.stop();
    if (this.homey.app.core) this.homey.app.core.detach(this.getData().id);
  }

  /** Deleted by the user: with the last heat pump the app forgets the Itho login. */
  async onDeleted() {
    this._gone = true;
    if (this.controller) this.controller.stop();
    if (!this.homey.app.core) return;
    const { id } = this.getData();
    const others = this.driver.getDevices().filter((device) => device.getData().id !== id).length;
    this.homey.app.core.remove(id, { others });
  }
}

module.exports = WpuDevice;
