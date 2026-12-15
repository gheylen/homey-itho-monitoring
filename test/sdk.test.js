'use strict';

/*
 * The SDK wiring (app.js, drivers/wpu/) before and around its start: nothing
 * may hang or throw a raw TypeError at the user while the app is starting
 * or after its start failed. The `homey` module is test/fake-homey.js here.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const FAKE_HOMEY = path.join(__dirname, 'fake-homey.js');
const resolve = Module._resolveFilename;
Module._resolveFilename = function resolveHomey(request, ...rest) {
  return request === 'homey' ? FAKE_HOMEY : resolve.call(this, request, ...rest);
};
const IthoMonitoringApp = require('../app');
const WpuDevice = require('../drivers/wpu/device');
const WpuDriver = require('../drivers/wpu/driver');

const t = (key) => `t:${key}`;

/** `promise`, or a rejection after 1 s, so a test of something that must not hang fails instead of hanging. */
function within1s(promise) {
  let timer;
  const limit = new Promise((resolve, reject) => {
    // eslint-disable-next-line homey-app/global-timers -- a test, not the app
    timer = setTimeout(() => reject(new Error('still waiting after 1 s')), 1000);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** A homey object for app.js; `fail` makes the clock throw, as a failing start would. */
function appHomey({ fail = false } = {}) {
  return {
    __: t,
    manifest: { version: '1.0.0' },
    i18n: { getLanguage: () => 'en' },
    settings: { get: () => null, set: () => {} },
    clock: {
      getTimezone: () => 'Europe/Brussels',
      on: () => {
        if (fail) throw new Error('clock not available');
      },
    },
    drivers: { getDriver: () => ({ getDevices: () => [] }) },
    flow: { getTriggerCard: () => ({ trigger: async () => {} }) },
    notifications: { createNotification: async () => {} },
    dashboards: { getWidget: () => ({ registerSettingAutocompleteListener: () => {} }) },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  };
}

test('the status page answers before the app has started, with no login and no problems', () => {
  const app = new IthoMonitoringApp();
  app.homey = appHomey();
  const report = app.statusReport();
  assert.equal(report.login, 'none');
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.heatPumps, []);
  assert.equal(typeof report.text, 'string');
});

test('when the app fails to start, what waits for it gets the error instead of waiting forever', async () => {
  const app = new IthoMonitoringApp();
  app.homey = appHomey({ fail: true });
  const waiting = app.ready; // a device that started first
  await assert.rejects(app.onInit(), { message: 'clock not available' });
  await assert.rejects(within1s(waiting), { message: 'clock not available' });
  await assert.rejects(within1s(app.ready), { message: 'clock not available' });
});

test('a heat pump whose app failed to start shows that, localized, instead of failing its start', async () => {
  const device = new WpuDevice();
  const failed = Promise.reject(new Error('clock not available'));
  failed.catch(() => {});
  device.homey = { __: t, app: { ready: failed } };
  await within1s(device.onInit());
  assert.equal(device.unavailable, 't:errors.not_ready');
});

test('the read-now Flow action on a heat pump that is still starting answers with a localized error', async () => {
  const device = new WpuDevice();
  device.homey = { __: t, app: {} };
  await assert.rejects(device.refresh(), { message: 't:errors.not_ready' });
});

test('pairing while the app failed to start answers with a localized error, not a TypeError', async () => {
  const driver = new WpuDriver();
  const failed = Promise.reject(new Error('clock not available'));
  failed.catch(() => {});
  driver.homey = { __: t, app: { ready: failed } };
  await assert.rejects(driver._login({ username: 'someone@example.test', password: 'x' }), { message: 't:errors.not_ready' });
});

test('the status page, settings, restart and deletion work for a heat pump whose start failed', async () => {
  const device = new WpuDevice();
  const failed = Promise.reject(new Error('clock not available'));
  failed.catch(() => {});
  device.homey = { __: t, app: { ready: failed } };
  await within1s(device.onInit());
  const app = new IthoMonitoringApp();
  app.homey = { ...appHomey(), drivers: { getDriver: () => ({ getDevices: () => [device] }) } };
  assert.deepEqual(app.statusReport().heatPumps, []);
  assert.equal(device.widgetSnapshot(), null);
  await device.onSettings({ newSettings: {} });
  await device.onUninit();
  await device.onDeleted();
});
