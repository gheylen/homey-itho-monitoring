'use strict';

/*
 * The heat pump group at the top of the device settings: what Itho says
 * about the heat pump, filled in by the app and read-only for the user. The
 * serial number lives there and nowhere else.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AppCore, pairingList } = require('../lib/core');
const { DISCOVERY } = require('../lib/contract');
const { statusReport } = require('../lib/status');
const { formatDay, formatTime } = require('../lib/time');
const { WpuController } = require('../lib/wpu');
const {
  DEVICE_ID, TZ, clockTimers, deviceAdapter, harness, ithoWorld, memoryStore, metricsJson, reportOf,
} = require('./helpers');

const ROOT = path.join(__dirname, '..');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SERIAL = 'SN-TEST-1';
const DETAILS = ['info_model', 'info_type', 'info_serial', 'info_since', 'info_latest', 'info_history'];

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const nl = readJson('locales/nl.json');
/** The app's Dutch strings, as the Homey's `__` gives them. */
const dutch = (key) => key.split('.').reduce((node, k) => (node ? node[k] : undefined), nl) || key;

/** The app and one heat pump against the fake Itho; `restartOf` restarts that app with its stores and settings. */
function appWithHeatPump({ restartOf = null } = {}) {
  const timers = restartOf ? restartOf.timers : clockTimers(Date.parse('2026-12-14T09:00:00Z'));
  const world = restartOf ? restartOf.world : ithoWorld({ now: timers.now, freshMetrics: true });
  const net = restartOf ? restartOf.net : { failDetails: false, down: false, queries: 0 };
  const transport = async (req) => {
    if (req.url.includes(DISCOVERY.addressPath)) net.queries += 1;
    if (net.down) return { status: 503, body: '<html>down</html>' };
    if (net.failDetails && req.url.includes(DISCOVERY.addressPath)) return { status: 500, body: 'server error' };
    return world.transport(req);
  };
  const logs = restartOf ? restartOf.logs : [];
  const store = restartOf ? restartOf.store : memoryStore();
  const core = new AppCore({
    settings: store, transport, log: (line) => logs.push(line), timers, now: timers.now,
  });
  const device = deviceAdapter({
    timers,
    log: core.wrapLog((...a) => logs.push(a.join(' '))),
    store: restartOf ? restartOf.device.store : new Map(),
    settings: restartOf ? restartOf.device.settings : {},
  });
  device.adapter.language = () => 'nl';
  device.adapter.t = dutch;
  const controller = new WpuController({
    adapter: device.adapter,
    client: core.client,
    problems: core.problems,
    isLoginExpired: () => core.loginExpired,
    requestMetrics: () => core.refreshMetrics(),
    now: timers.now,
    deviceInfo: () => core.deviceInfo(DEVICE_ID),
  });
  /** Device queries sent, answered or not. */
  const queries = () => net.queries;
  return {
    timers, world, net, logs, store, core, device, controller, queries,
  };
}

/** Pairing as the driver runs it: log in, list, add the heat pump. */
async function pair(s) {
  await s.core.start();
  const found = await s.core.login({ ...s.world.credentials(), pairing: true });
  const list = pairingList(found, { fallbackName: 'Warmtepomp' });
  s.core.adopt(DEVICE_ID);
  await s.controller.init();
  s.core.attach(DEVICE_ID, s.controller);
  await s.controller.whenDetailsWritten();
  return { found, list };
}

/** The saved answer with every value taken at `atMs`. */
function metricsAt(atMs, overrides = {}) {
  const json = metricsJson(overrides);
  for (const m of json.results[DEVICE_ID].metrics) m.timeStamp = atMs;
  return json;
}

test('the device settings open with a read-only heat pump group, in English and Dutch', () => {
  const [group, ...rest] = readJson('drivers/wpu/driver.settings.compose.json');
  assert.deepEqual(group.label, { en: 'Heat pump', nl: 'Warmtepomp' });
  assert.deepEqual(group.children.map((c) => c.id), DETAILS);
  for (const child of group.children) {
    assert.equal(child.type, 'label', child.id);
    assert.ok(child.label.en && child.label.nl, child.id);
  }
  assert.ok(rest.length > 0, 'the alert settings follow');
  for (const lang of ['en', 'nl']) {
    const { info } = readJson(`locales/${lang}.json`);
    assert.deepEqual(Object.keys(info).sort(), ['fetching', 'history_busy', 'history_done'], lang);
  }
});

test('pairing fills in the model, type and serial number from the device query it already makes', async () => {
  const s = appWithHeatPump();
  await pair(s);
  assert.equal(s.device.settings.info_model, '5G - 00000');
  assert.equal(s.device.settings.info_type, 'WPU');
  assert.equal(s.device.settings.info_serial, SERIAL);
  assert.equal(s.queries(), 1, 'the pairing\'s own query');
  await s.timers.runFor(2 * HOUR);
  assert.equal(s.queries(), 1, 'no query of its own on the first day');
  s.core.stop();
  s.controller.stop();
});

test('the serial number shows only in the heat pump\'s settings: never in the logs, the diagnostics, the status page, an error or the pairing list', async () => {
  const s = appWithHeatPump();
  const { found, list } = await pair(s);
  await s.timers.runFor(2 * HOUR);
  s.net.down = true; // failures write to the log
  await s.timers.runFor(HOUR);
  s.net.down = false;
  await s.timers.runFor(HOUR);
  await s.core.login(s.world.credentials()); // a repair
  await assert.rejects(s.core.login({ ...s.world.credentials(), deviceIds: [DEVICE_ID, '00000000-0000-4000-8000-0000000000ff'] }),
    (err) => !String(err.message).includes(SERIAL));
  await s.timers.runFor(DAY + HOUR); // the daily query
  assert.equal(s.queries(), 4, 'pairing, the repair, the refused login, the daily query');
  assert.equal(s.device.settings.info_serial, SERIAL);
  const report = statusReport({
    app: s.core.status(),
    heatPumps: [{ name: 'Warmtepomp', available: true, ...s.controller.status() }],
    nowMs: s.timers.now(),
    timeZone: TZ,
    language: 'nl',
    version: '0.9.0',
    redact: (text) => s.core.redact(text),
  });
  assert.ok(s.logs.length > 20, `${s.logs.length} log lines`);
  for (const [where, text] of [
    ['the logs', s.logs.join('\n')],
    ['the diagnostics text', report.text],
    ['the status page', JSON.stringify(report)],
    ['the pairing list', JSON.stringify(list)],
    ['what pairing hands the driver', JSON.stringify(found)],
    ['the widgets', JSON.stringify(s.controller.snapshot())],
  ]) assert.ok(!text.includes(SERIAL), where);
  s.core.stop();
  s.controller.stop();
});

test('monitored since, latest values and energy history show in the Homey\'s language; a poll that changes nothing writes nothing', async () => {
  const h = harness();
  h.adapter.language = () => 'nl';
  h.adapter.t = dutch;
  h.client.report = async (id, { start }) => (start > Date.parse('2026-01-01T00:00:00Z')
    ? [124, 125, 126, 123, 439, 440].map((c) => reportOf(c, [['2026-12-01', c], ['2026-12-14', c + 5]]))
    : [reportOf(124, [])]);
  await h.controller.init();
  await h.controller.whenDetailsWritten();
  assert.equal(h.adapter.getSettings().info_since, 'Wordt nog opgehaald');
  assert.equal(h.adapter.getSettings().info_history, '0 dagen tot nu toe; oudere jaren worden nog opgehaald');
  await h.controller.pollHistory();
  await h.controller.pollHistory();
  assert.equal(h.controller.status().backfillDone, true);
  const dataAt = h.now() - MIN;
  h.client.metrics = metricsAt(dataAt);
  await h.poll();
  await h.controller.whenDetailsWritten();
  const days = h.controller.status().historyDays;
  assert.ok(days >= 2, `${days} days`);
  assert.equal(h.adapter.getSettings().info_since, formatDay('2026-12-01', 'nl'));
  assert.equal(h.adapter.getSettings().info_since, '1 dec 2026');
  assert.equal(h.adapter.getSettings().info_latest, formatTime(dataAt, TZ, 'nl'));
  assert.equal(h.adapter.getSettings().info_history, `${days} dagen, volledig`);

  const writes = h.settingsWrites.length;
  await h.poll(); // the same answer
  await h.poll();
  await h.controller.whenDetailsWritten();
  assert.equal(h.settingsWrites.length, writes, 'nothing changed, nothing written');
  // newer values: the time is written at most once an hour
  h.setNow(h.now() + 30 * MIN);
  h.client.metrics = metricsAt(h.now() - MIN);
  await h.poll();
  await h.controller.whenDetailsWritten();
  assert.equal(h.settingsWrites.length, writes);
  h.setNow(h.now() + 31 * MIN);
  h.client.metrics = metricsAt(h.now() - MIN);
  await h.poll();
  await h.controller.whenDetailsWritten();
  assert.deepEqual(h.settingsWrites.slice(writes), [{ info_latest: formatTime(h.now() - MIN, TZ, 'nl') }]);
});

test('the heat pump\'s details are asked again at most once a day, on the existing metrics poll, also across a restart; a change shows in the settings', async () => {
  const s = appWithHeatPump();
  await pair(s);
  await s.timers.runFor(23 * HOUR);
  assert.equal(s.queries(), 1);
  s.world.devices[0].deviceModel.name = 'WPU 5G';
  await s.timers.runFor(2 * HOUR);
  assert.equal(s.queries(), 2);
  await s.controller.whenDetailsWritten();
  assert.equal(s.device.settings.info_model, 'WPU 5G');
  s.core.stop();
  s.controller.stop();

  const r = appWithHeatPump({ restartOf: s });
  await r.core.start();
  await r.controller.init();
  r.core.attach(DEVICE_ID, r.controller);
  await r.timers.runFor(HOUR);
  assert.equal(r.queries(), 2, 'not again within a day of the last query');
  assert.equal(r.device.settings.info_serial, SERIAL, 'the settings keep it across the restart');
  await r.timers.runFor(DAY);
  assert.equal(r.queries(), 3);
  r.core.stop();
  r.controller.stop();
});

test('a failed details update, at Itho or in the settings, never stops polling or triggers', async () => {
  // the settings refuse the write, or never answer
  for (const setSettings of [async () => {
    throw new Error('settings refused');
  }, () => new Promise(() => {})]) {
    const h = harness();
    h.adapter.setSettings = setSettings;
    h.client.metrics = metricsAt(h.now() - MIN, { P_Sens: 0.9 });
    await h.poll();
    await h.controller.pollHistory().catch(() => {});
    h.client.metrics = metricsAt(h.now() - MIN, { P_Sens: 0.8 });
    await h.poll();
    assert.equal(h.caps.get('itho_water_pressure'), 0.8);
    assert.deepEqual(h.triggers.filter((t) => t.card === 'water_pressure_low').map((t) => t.tokens), [{ pressure: 0.9 }]);
    assert.equal(h.status.available, true);
  }
  const refused = harness();
  refused.adapter.setSettings = async () => {
    throw new Error('settings refused');
  };
  await refused.controller.init();
  await refused.controller.whenDetailsWritten();
  assert.ok(refused.logs.some((l) => /^Could not update the heat pump details in its settings/.test(l)), refused.logs.join('\n'));

  // Itho does not answer the daily query: the metrics poll goes on, and it is tried again the next day
  const s = appWithHeatPump();
  await pair(s);
  s.net.failDetails = true;
  const polls = s.world.metricsCalls || 0;
  await s.timers.runFor(DAY + 2 * HOUR);
  assert.equal(s.queries(), 2, 'one failed try, not one per poll');
  assert.ok(s.world.metricsCalls - polls > 100, `${s.world.metricsCalls - polls} polls`);
  assert.equal(s.core.metricsPoller.failures, 0);
  assert.equal(s.device.status.available, true);
  assert.ok(s.logs.some((l) => /^Heat pump details not updated: addresses: HTTP 500/.test(l)));
  assert.equal(s.device.settings.info_serial, SERIAL, 'kept from pairing');
  s.core.stop();
  s.controller.stop();
});
