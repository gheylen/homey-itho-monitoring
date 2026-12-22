'use strict';

/*
 * The SDK wiring as a user goes through it: app.js and drivers/wpu/ on
 * test/fake-homey.js, against the fake Itho, on one fake clock. Two heat pumps
 * are paired, polled, logged out, repaired and deleted.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const http = require('../lib/http');
const { WIDGETS } = require('../lib/widgets');
const {
  DEVICE_ID, clockTimers, ithoWorld, metricsJson,
} = require('./helpers');

const FAKE_HOMEY = path.join(__dirname, 'fake-homey.js');
const DEVICE_2 = '00000000-0000-4000-8000-000000000003';
const MIN = 60 * 1000;

/** app.js and the driver, loaded with this file's transport in place of the network. */
let transport = null;
function load() {
  const files = ['../app', '../drivers/wpu/device', '../drivers/wpu/driver'].map((file) => require.resolve(file));
  const kept = files.map((file) => require.cache[file]);
  const { httpsTransport } = http;
  const resolve = Module._resolveFilename;
  Module._resolveFilename = function resolveHomey(request, ...rest) {
    return request === 'homey' ? FAKE_HOMEY : resolve.call(this, request, ...rest);
  };
  http.httpsTransport = () => (request) => transport(request);
  for (const file of files) delete require.cache[file];
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    return files.map((file) => require(file));
  } finally {
    Object.assign(http, { httpsTransport });
    Module._resolveFilename = resolve;
    files.forEach((file, i) => {
      if (kept[i]) require.cache[file] = kept[i];
      else delete require.cache[file];
    });
  }
}
const [App, Device, Driver] = load();

/** One Homey with the app on it and nothing paired yet. */
async function homeyWithApp() {
  // Date.now is the app's clock, so the timers start from it and the fake Itho follows
  const timers = clockTimers(Date.now());
  const world = ithoWorld({ now: timers.now, freshMetrics: true });
  world.devices.push({ deviceIdent: DEVICE_2, serialNumber: 'SN-TEST-3', deviceModel: { name: '5G - 00000', deviceType: { name: 'WPU' } } });
  const answer = metricsJson({ T_BoilTop: 50 });
  answer.results[DEVICE_2] = structuredClone(answer.results[DEVICE_ID]);
  world.metrics = answer;
  transport = world.transport;
  const seen = {
    fired: [], notes: [], widgets: {}, cards: {}, devices: [], settings: new Map(),
  };
  const card = (id) => ({
    registerRunListener: (fn) => {
      seen.cards[id] = fn;
    },
    trigger: async (...args) => {
      const [device, tokens, state] = args[0] instanceof Device ? args : [null, args[0]];
      seen.fired.push({
        id, device: device && device.getData().id, tokens, state,
      });
    },
  });
  const clock = {};
  const homey = {
    __: (key) => `t:${key}`,
    manifest: { version: '1.0.0' },
    i18n: { getLanguage: () => 'en' },
    settings: { get: (key) => (seen.settings.has(key) ? structuredClone(seen.settings.get(key)) : null), set: (key, value) => seen.settings.set(key, structuredClone(value)) },
    clock: {
      getTimezone: () => clock.zone || 'Europe/Brussels',
      on: (event, fn) => {
        clock[event] = fn;
      },
    },
    flow: {
      getTriggerCard: card, getDeviceTriggerCard: card, getConditionCard: card, getActionCard: card,
    },
    notifications: { createNotification: async ({ excerpt }) => seen.notes.push(excerpt) },
    dashboards: {
      getWidget: (id) => ({
        registerSettingAutocompleteListener: (name, fn) => {
          seen.widgets[id] = fn;
        },
      }),
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  };
  const app = Object.assign(new App(), { homey });
  homey.app = app;
  const driver = Object.assign(new Driver(), { homey, getDevices: () => [...seen.devices] });
  homey.drivers = { getDriver: () => driver };
  // the app reads Date.now: it has to be the timers' clock
  const { now } = Date;
  Date.now = timers.now;
  await app.onInit();
  await driver.onInit();
  const add = async ({ name, data }) => {
    const device = Object.assign(new Device(), {
      homey, driver, name, data,
    });
    seen.devices.push(device);
    await device.onInit();
    return device;
  };
  const session = async (open) => {
    const handlers = {};
    await open({
      setHandler: (event, fn) => {
        handlers[event] = fn;
      },
    });
    return handlers;
  };
  const login = { username: world.email, password: world.password };
  return {
    app,
    driver,
    world,
    timers,
    seen,
    clock,
    add,
    login,
    pair: () => session((s) => driver.onPair(s)),
    repair: () => session((s) => driver.onRepair(s)),
    remove: async (device) => {
      seen.devices.splice(seen.devices.indexOf(device), 1);
      await device.onDeleted();
      await device.onUninit();
    },
    done: async () => {
      for (const device of seen.devices) await device.onUninit();
      await app.onUninit();
      Date.now = now;
    },
  };
}

/** The same with both heat pumps paired and read once. */
async function withTwoHeatPumps(run) {
  const h = await homeyWithApp();
  try {
    const pairing = await h.pair();
    assert.equal(await pairing.login(h.login), true);
    const offered = await pairing.list_devices();
    assert.deepEqual(offered.map(({ data }) => data.id), [DEVICE_ID, DEVICE_2]);
    assert.equal(h.seen.settings.has('credentials'), false, 'nothing is stored before a heat pump is added');
    const pumps = [await h.add(offered[0]), await h.add(offered[1])];
    assert.equal(h.seen.settings.has('credentials'), true);
    await h.timers.runFor(MIN);
    await run({ ...h, pumps });
  } finally {
    await h.done();
  }
}

test('pairing to polling: both heat pumps get their own values', () => withTwoHeatPumps(async ({
  pumps, world, timers, seen, app,
}) => {
  for (const pump of pumps) {
    assert.equal(pump.getCapabilityValue('measure_temperature.tank_top'), 50);
    assert.equal(pump.getAvailable(), true);
  }
  world.metrics.results[DEVICE_2].metrics.find((m) => m.name === 'T_BoilTop').value = 38;
  await timers.runFor(6 * MIN);
  assert.deepEqual(pumps.map((pump) => pump.getCapabilityValue('measure_temperature.tank_top')), [50, 38]);
  const below = seen.fired.filter(({ id }) => id === 'tank_top_below');
  assert.deepEqual(below.map(({ device, tokens, state }) => [device, tokens, state]), [[DEVICE_2, { temperature: 38 }, { previous: 50, current: 38 }]]);
  // the driver decides per Flow whether the limit was crossed
  assert.equal(await seen.cards.tank_top_below({ temperature: 40 }, below[0].state), true);
  assert.equal(await seen.cards.tank_top_below({ temperature: 35 }, below[0].state), false);
  assert.equal(await seen.cards.temperature_changed({ sensor: 'tank_top' }, { sensor: 'tank_top' }), true);
  assert.equal(await seen.cards.temperature_changed({ sensor: 'room' }, { sensor: 'tank_top' }), false);
  const report = app.statusReport();
  assert.deepEqual([report.login, report.heatPumps.length], ['ok', 2]);
  assert.ok(!report.text.includes(world.email) && !report.text.includes(DEVICE_ID));
}));

test('pairing says so when every heat pump is already added, and a wrong password never reaches a list', () => withTwoHeatPumps(async ({ pair, login }) => {
  const again = await pair();
  await again.login(login);
  await assert.rejects(again.list_devices(), { message: 't:errors.already_added' });
  await assert.rejects(again.login({ ...login, password: 'wrong' }), /t:errors\.bad_credentials/);
  await assert.rejects((await pair()).login({}), /t:errors\.bad_credentials/);
}));

test('conditions answer for the heat pump of the card, and give an error while a value is not known', () => withTwoHeatPumps(async ({ pumps, seen }) => {
  const [one, two] = pumps;
  const { cards } = seen;
  await one.setCapabilityValue('itho_mode', 'heating');
  await one.setCapabilityValue('itho_compressor', true);
  await two.setCapabilityValue('itho_compressor', false);
  assert.deepEqual([await cards.mode_is({ device: one, mode: 'heating' }), await cards.mode_is({ device: one, mode: 'cooling' })], [true, false]);
  assert.deepEqual([await cards.compressor_running({ device: one }), await cards.compressor_running({ device: two })], [true, false]);
  const warm = (comparison, temperature) => cards.temperature_is({
    device: one, sensor: 'tank_top', comparison, temperature,
  });
  assert.deepEqual([await warm('above', 45), await warm('below', 45)], [true, false]);
  for (const id of ['itho_mode', 'itho_compressor', 'measure_temperature.tank_top']) await one.setCapabilityValue(id, null);
  for (const ask of [
    () => cards.mode_is({ device: one, mode: 'heating' }), () => cards.compressor_running({ device: one }), () => warm('above', 45),
  ]) await assert.rejects(ask, { message: 't:errors.not_known' });
}));

test('an expired login: one Flow card, one notification, both unavailable; repair brings both back', () => withTwoHeatPumps(async ({
  app, pumps, seen, timers, repair, login, world,
}) => {
  app.core.sessions.markExpired('test');
  await timers.settle();
  assert.deepEqual(seen.fired.filter(({ id }) => id === 'login_expired').length, 1);
  assert.deepEqual(seen.notes, ['t:notifications.login_expired']);
  assert.deepEqual(pumps.map(({ unavailable }) => unavailable), ['t:errors.login_expired', 't:errors.login_expired']);
  await assert.rejects(seen.cards.refresh({ device: pumps[0] }), { message: 't:errors.login_expired' });
  await timers.runFor(20 * 60 * MIN);
  const calls = world.metricsCalls;
  const handlers = await repair();
  assert.equal(await handlers.login(login), true);
  await timers.runFor(MIN);
  assert.deepEqual(pumps.map((pump) => pump.getAvailable()), [true, true]);
  assert.ok(world.metricsCalls > calls);
  assert.deepEqual(app.statusReport().problems, [], 'the time without a login is no data problem');
  assert.equal(seen.fired.filter(({ id }) => id === 'data_problem').length, 0);
}));

test('deleting: the login stays for the heat pump that is left, also one that is still starting, and goes with the last', () => withTwoHeatPumps(async ({
  app, pumps, seen, remove, timers, world,
}) => {
  const [one, two] = pumps;
  await two.onUninit(); // as during its start: not in the shared poll
  app.core.problems.seen(DEVICE_ID, 'faults', 'something odd');
  await remove(one);
  assert.equal(app.core.sessions.credentials.email, world.email);
  assert.deepEqual(app.statusReport().problems, [], 'what was wrong with it went along');
  await remove(two);
  assert.equal(app.core.sessions.credentials, null);
  assert.equal(app.core.sessions.session, null);
  const { length } = world.calls;
  await timers.runFor(3 * 60 * MIN);
  assert.equal(world.calls.length, length, 'nothing asks Itho any more');
  assert.deepEqual(seen.devices, []);
}));

test('a heat pump deleted while it starts leaves nothing running, and a repair that ends after the last deletion stores nothing', async () => {
  const h = await homeyWithApp();
  try {
    const pairing = await h.pair();
    await pairing.login(h.login);
    const [offer] = await pairing.list_devices();
    const starting = h.add(offer);
    const [device] = h.seen.devices;
    await h.remove(device);
    await starting;
    const { length } = h.world.calls;
    await h.timers.runFor(60 * MIN);
    assert.equal(h.world.calls.length, length);

    const again = await h.pair();
    await again.login(h.login);
    const pump = await h.add(offer);
    const answers = transport;
    let open;
    const gate = new Promise((resolve) => {
      open = resolve;
    });
    transport = async (request) => {
      if (request.url.includes('/sso/initiate')) await gate;
      return answers(request);
    };
    const repair = (await h.repair()).login(h.login);
    await h.timers.settle();
    await h.remove(pump);
    open();
    await assert.rejects(repair, /t:errors\.device_not_found/);
    assert.equal(h.app.core.sessions.credentials, null);
  } finally {
    await h.done();
  }
});

test('widgets: a choice by name, the heat pump that was chosen, and never another one in its place', () => withTwoHeatPumps(async ({
  app, pumps, seen, remove,
}) => {
  assert.deepEqual(Object.keys(seen.widgets).sort(), [...WIDGETS].sort());
  pumps[1].name = 'Zolder';
  assert.deepEqual(await seen.widgets[WIDGETS[0]]('zol'), [{ name: 'Zolder', id: DEVICE_2 }]);
  assert.equal((await seen.widgets[WIDGETS[0]]('')).length, 2);
  await pumps[1].setCapabilityValue('measure_temperature.tank_top', 41);
  const payload = await app.widgetData('status', { device: DEVICE_2 });
  assert.ok(JSON.stringify(payload).includes('41') && !payload.error);
  assert.deepEqual(await app.widgetData('status', {}), { error: 'pick_device' });
  await remove(pumps[1]);
  assert.deepEqual(await app.widgetData('status', { device: DEVICE_2 }), { error: 'pick_device' });
  assert.equal((await app.widgetData('status', {})).error, undefined, 'the only one needs no choice');
  await remove(pumps[0]);
  assert.deepEqual(await app.widgetData('status', {}), { error: 'no_device' });
}));

test('settings reach the alerts at once, the read-now card reads, and the time zone follows Homey', () => withTwoHeatPumps(async ({
  app, pumps, seen, clock, world, timers,
}) => {
  const pressure = pumps[0].getCapabilityValue('itho_water_pressure');
  await pumps[0].onSettings({ newSettings: { water_pressure_low: Math.min(2, pressure + 0.3) } });
  await timers.runFor(3 * MIN);
  const calls = world.metricsCalls;
  await seen.cards.refresh({ device: pumps[0] });
  assert.equal(world.metricsCalls, calls + 1);
  assert.deepEqual(seen.fired.filter(({ id }) => id === 'water_pressure_low').map(({ device }) => device), [DEVICE_ID]);
  clock.zone = 'America/New_York';
  clock.timezoneChange();
  assert.equal(app.statusReport().timeZone, 'America/New_York');
}));

/** Holds every request whose address contains `part` until the returned function lets them go, with `answer` when given. */
function hold(part, answer = null) {
  const send = transport;
  let open;
  const gate = new Promise((resolve) => {
    open = resolve;
  });
  const held = { count: 0 };
  transport = async (request) => {
    if (!request.url.includes(part)) return send(request);
    held.count += 1;
    await gate;
    return answer || send(request);
  };
  held.release = () => {
    transport = send;
    open();
  };
  return held;
}

test('deleting both heat pumps while their history comes in is no expired login', () => withTwoHeatPumps(async ({
  app, pumps, seen, remove, timers,
}) => {
  const reports = hold('/report/');
  await timers.runFor(3 * MIN);
  assert.ok(reports.count > 0);
  for (const pump of pumps) await remove(pump);
  reports.release();
  await timers.settle();
  await timers.settle();
  assert.deepEqual([app.core.loginExpired, seen.notes, seen.fired.filter(({ id }) => id === 'login_expired')], [false, [], []]);
}));

test('a heat pump deleted while its request runs leaves no data problem behind', () => withTwoHeatPumps(async ({
  app, pumps, seen, remove, timers,
}) => {
  const reports = hold(`${DEVICE_2}/report/`, { status: 404, body: '' });
  await timers.runFor(5 * MIN);
  assert.ok(reports.count > 0);
  await remove(pumps[1]);
  reports.release();
  await timers.runFor(70 * MIN);
  assert.deepEqual([app.statusReport().problems, seen.fired.filter(({ id }) => id === 'data_problem')], [[], []]);
}));

test('a repair while a pairing page logs in with the same password still repairs', () => withTwoHeatPumps(async ({
  app, pumps, pair, repair, login, timers,
}) => {
  app.core.sessions.markExpired('test');
  await timers.settle();
  const both = [(await pair()).login(login), (await repair()).login(login)];
  await Promise.all(both);
  await timers.settle();
  assert.deepEqual([app.core.loginExpired, pumps.map((pump) => pump.getAvailable())], [false, [true, true]]);
}));

test('the status page speaks of a next login attempt only after a failed one', () => withTwoHeatPumps(async ({ app, world, timers }) => {
  world.renewMode = 'reject';
  await timers.runFor(56 * MIN);
  assert.ok(world.selfAssertedCalls > 1, 'logged in again');
  assert.deepEqual([app.statusReport().login, app.statusReport().nextLoginAt], ['ok', null]);
}));

test('the status page plans no renewal without a login that works', () => withTwoHeatPumps(async ({ app, timers }) => {
  assert.notEqual(app.statusReport().nextRenewalAt, null);
  app.core.sessions.markExpired('test');
  await timers.settle();
  assert.equal(app.statusReport().nextRenewalAt, null);
}));

test('a login that answers oddly for two hours is one problem, told once, and over when it works again', () => withTwoHeatPumps(async ({
  app, world, seen, timers,
}) => {
  world.renewMode = 'reject';
  world.loginMode = 'callback-400';
  await timers.runFor(3 * 60 * MIN);
  assert.equal(app.statusReport().login, 'failing');
  assert.equal(app.statusReport().problems.filter(({ area }) => area === 'login').length <= 1, true);
  assert.ok(seen.fired.filter(({ id, tokens }) => id === 'data_problem' && /areas\.login/.test(tokens.what)).length <= 1);
  world.renewMode = 'json-string';
  world.loginMode = 'ok';
  await timers.runFor(5 * 60 * MIN);
  assert.deepEqual([app.statusReport().login, app.statusReport().problems], ['ok', []]);
}));

test('a problem names its heat pump, and is told also after the login stopped', () => withTwoHeatPumps(async ({
  app, seen, pumps, timers,
}) => {
  app.core.problems.seen(DEVICE_2, 'faults', 'something odd');
  app.core.problems.seen('app', 'login', 'a changed page');
  app.core.sessions.markExpired('test');
  await timers.runFor(95 * MIN);
  const told = seen.fired.filter(({ id }) => id === 'data_problem').map(({ tokens }) => tokens.what);
  assert.equal(told.length, 2, told.join());
  assert.ok(told[0].startsWith(`${pumps[1].getName()}: t:settings.areas.faults`), told[0]);
  assert.ok(told[1].startsWith('t:settings.areas.login'), told[1]);
  assert.ok(app.statusReport().problems.some(({ text }) => text.startsWith(`${pumps[1].getName()}: `)));
}));

test('a configuration that could not be read is read again within the hour, a good one once a day', () => withTwoHeatPumps(async ({ app, timers }) => {
  await timers.runFor(23 * 60 * MIN);
  let fetches = 0;
  const { refresh } = app.core.config;
  let broken = true;
  app.core.config.refresh = (options) => {
    fetches += 1;
    return broken ? Promise.reject(new Error('maintenance')) : refresh.call(app.core.config, options);
  };
  await timers.runFor(2 * 60 * MIN);
  assert.ok(fetches >= 2, `${fetches}`);
  broken = false;
  await timers.runFor(40 * MIN);
  const good = fetches;
  await timers.runFor(20 * 60 * MIN);
  assert.equal(fetches, good);
}));

test('a widget greys out a heat pump that is not available', () => withTwoHeatPumps(async ({ app, pumps, timers }) => {
  assert.equal(pumps[0].widgetSnapshot().available, true);
  app.core.sessions.markExpired('test');
  await timers.settle();
  assert.equal(pumps[0].widgetSnapshot().available, false);
}));

test('"Read the values now" fails when Itho answers without values for the heat pump, and works again after a good answer', () => withTwoHeatPumps(async ({
  world, pumps, timers,
}) => {
  const all = world.metrics.results[DEVICE_2];
  delete world.metrics.results[DEVICE_2];
  await timers.runFor(6 * MIN);
  await assert.rejects(pumps[1].refresh());
  await pumps[0].refresh();
  world.metrics.results[DEVICE_2] = all;
  await timers.runFor(12 * MIN);
  await pumps[1].refresh();
}));

test('a session without an expiry, as Itho sends it, is a login that works; it fails once a login failed', () => withTwoHeatPumps(async ({ app, world, timers }) => {
  world.expiresInMs = null;
  await timers.runFor(2 * 60 * MIN);
  const { login, expiresAt, nextLoginAt } = app.statusReport();
  assert.deepEqual([login, expiresAt, nextLoginAt], ['ok', null, null]);
  world.renewMode = 'reject';
  world.loginMode = 'page-500';
  world.force401 = Infinity;
  await timers.runFor(60 * MIN);
  assert.equal(app.statusReport().login, 'failing');
}));
