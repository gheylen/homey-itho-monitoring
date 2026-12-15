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
  }

  getData() {
    return { id: '00000000-0000-4000-8000-000000000001' };
  }

  async setUnavailable(message) {
    this.unavailable = message;
  }
}

class Driver extends SimpleClass {
  getDevices() {
    return [];
  }
}

module.exports = { App, Device, Driver };
