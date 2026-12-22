'use strict';

const Homey = require('homey');
const { pairingList } = require('../../lib/core');
const { CODES, IthoError, userMessage } = require('../../lib/errors');
const { crossedBelow } = require('../../lib/hotwater');
const { TEMPERATURE_SENSORS, compareTemperature, modeIs } = require('../../lib/flow');

/** Thin SDK wiring: Flow cards, pairing and repair. Logic lives in lib/. */
class WpuDriver extends Homey.Driver {
  async onInit() {
    const { flow } = this.homey;
    flow.getDeviceTriggerCard('tank_top_below')
      .registerRunListener(async (args, state) => crossedBelow(state.previous, state.current, args.temperature));
    flow.getDeviceTriggerCard('temperature_changed')
      .registerRunListener(async (args, state) => args.sensor === state.sensor);
    flow.getConditionCard('mode_is')
      .registerRunListener(async (args) => modeIs(this._known(args.device, 'itho_mode'), args.mode));
    flow.getConditionCard('compressor_running')
      .registerRunListener(async (args) => this._known(args.device, 'itho_compressor') === true);
    flow.getConditionCard('temperature_is')
      .registerRunListener(async (args) => compareTemperature(
        this._known(args.device, TEMPERATURE_SENSORS[args.sensor]), args.comparison, args.temperature,
      ));
    flow.getActionCard('refresh')
      .registerRunListener(async (args) => args.device.refresh());
  }

  /** A value for a condition: unknown is an error, or "is not" would answer yes. */
  _known(device, capability) {
    const value = device.getCapabilityValue(capability);
    if (value === null || value === undefined) throw new Error(this.homey.__('errors.not_known'));
    return value;
  }

  /** The sentence the user sees for an error, plus Itho's own words where it gave any. */
  _message(err) {
    return userMessage(err, (key) => this.homey.__(key), { pairing: true });
  }

  /**
   * A failed login names its step (already secret-free and redacted), so a
   * user's report says where it stopped.
   */
  _loginMessage(err, why) {
    const known = err && Object.values(CODES).includes(err.code);
    if (known && (err.detail || !err.step)) return this._message(err);
    const text = known ? this._message(err) : this.homey.__('errors.login_unknown');
    return why ? `${text} (${why})` : text;
  }

  _addedIds() {
    return this.getDevices().map((device) => device.getData().id);
  }

  /**
   * The login view's e-mail address and password; every heat pump already
   * added must stay visible. A login from pairing is stored once a heat pump
   * is added with it (lib/core.js adopt).
   */
  async _login({ username, password } = {}, { pairing = false } = {}) {
    let core;
    try {
      core = await this.homey.app.ready;
    } catch (err) {
      this.error(`Login while the app did not start: ${err.message}`);
      throw new Error(this.homey.__('errors.not_ready'));
    }
    try {
      return await core.login({
        email: username, password, deviceIds: this._addedIds(), pairing,
      });
    } catch (err) {
      const why = core.redact(String((err && err.message) || ''));
      this.log(`Login not accepted: ${why}`);
      throw new Error(this._loginMessage(err, why));
    }
  }

  async onPair(session) {
    let found = [];
    session.setHandler('login', async (data) => {
      found = await this._login(data, { pairing: true });
      return true;
    });
    session.setHandler('list_devices', async () => {
      const list = pairingList(found, { added: this._addedIds(), fallbackName: this.homey.__('device.name') });
      if (found.length > 0 && list.length === 0) throw new Error(this._message(new IthoError(CODES.ALREADY_ADDED)));
      return list;
    });
  }

  async onRepair(session) {
    session.setHandler('login', async (data) => {
      await this._login(data);
      return true;
    });
  }
}

module.exports = WpuDriver;
