/* eslint-disable max-classes-per-file */

'use strict';

/*
 * The Homey SDK classes as far as app.js and drivers/wpu/ use them, for
 * tests (test/sdk.test.js loads this in place of the `homey` module). The
 * real SDK is part of Homey's runtime and not an npm dependency.
 */

class SimpleClass {
  constructor() {
    this.logs = [];
  }

  log(...args) {
    this.logs.push(args.join(' '));
  }

  error(...args) {
    this.logs.push(`error: ${args.join(' ')}`);
  }
}

class App extends SimpleClass {}

class Device extends SimpleClass {
  constructor() {
    super();
    this.unavailable = null;
    this.data = { id: '00000000-0000-4000-8000-000000000001' };
    this.name = 'Itho';
    this.capabilities = new Map();
    this.stored = new Map();
    this.settings = {};
    this.warning = null;
  }

  getData() {
    return this.data;
  }

  getName() {
    return this.name;
  }

  getAvailable() {
    return this.unavailable === null;
  }

  async setAvailable() {
    this.unavailable = null;
  }

  async setUnavailable(message) {
    this.unavailable = message;
  }

  async setWarning(message) {
    this.warning = message;
  }

  async unsetWarning() {
    this.warning = null;
  }

  getSettings() {
    return { ...this.settings };
  }

  async setSettings(settings) {
    Object.assign(this.settings, settings);
  }

  getCapabilities() {
    return [...this.capabilities.keys()];
  }

  hasCapability(id) {
    return this.capabilities.has(id);
  }

  async addCapability(id) {
    this.capabilities.set(id, null);
  }

  async removeCapability(id) {
    this.capabilities.delete(id);
  }

  getCapabilityValue(id) {
    if (!this.capabilities.has(id)) throw new Error(`Invalid Capability: ${id}`);
    return this.capabilities.get(id);
  }

  async setCapabilityValue(id, value) {
    if (!this.capabilities.has(id)) throw new Error(`Invalid Capability: ${id}`);
    this.capabilities.set(id, value);
  }

  getStoreValue(key) {
    return this.stored.has(key) ? structuredClone(this.stored.get(key)) : null;
  }

  async setStoreValue(key, value) {
    this.stored.set(key, structuredClone(value));
  }
}

class Driver extends SimpleClass {
  getDevices() {
    return [];
  }
}

module.exports = { App, Device, Driver };
