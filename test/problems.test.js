'use strict';

/*
 * Itho data problems (lib/problems.js): what Itho serves that the app does
 * not expect. Each is logged once, listed on the status page, and fires the
 * app trigger "Itho data problem" once when it has lasted an hour.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AppCore } = require('../lib/core');
const { IthoError, CODES } = require('../lib/errors');
const { Problems, problem } = require('../lib/problems');
const { statusReport } = require('../lib/status');
const {
  DEVICE_ID, TZ, fixture, harness, ithoWorld, manualTimers, memoryStore, metricsJson, reportOf,
} = require('./helpers');

const MIN = 60 * 1000;

function without(json, names) {
  const entry = json.results[DEVICE_ID];
  entry.metrics = entry.metrics.filter((m) => !names.includes(m.name));
  return json;
}

/** Every value in a latestmetrics answer stamped `atMs` by Itho, as in a fresh answer. */
function stamp(json, atMs) {
  for (const m of json.results[DEVICE_ID].metrics) m.timeStamp = atMs;
  return json;
}

/** The saved answer, fresh at `atMs`. */
const freshAt = (atMs, overrides = {}) => stamp(metricsJson(overrides), atMs);

/** Itho answers with values it just took, as it does every few minutes. */
function freshAnswers(h) {
  const read = h.client.latestMetrics.bind(h.client);
  h.client.latestMetrics = async (...args) => stamp(await read(...args), h.now());
  return h;
}

/** A heat pump whose problems go to a Problems the test watches; `fresh`: Itho's answers are fresh. */
function watched({ fresh = true } = {}) {
  const fired = [];
  const logs = [];
  let h = null;
  const problems = new Problems({ now: () => h.now(), log: (line) => logs.push(line), onLasting: (what) => fired.push(what) });
  h = harness({ problems });
  if (fresh) freshAnswers(h);
  return {
    h, problems, fired, logs,
  };
}

test('a problem is logged once, fires once after an hour from when it began, and is over when a check no longer finds it', () => {
  let clock = 0;
  const fired = [];
  const logs = [];
  const p = new Problems({ now: () => clock, log: (line) => logs.push(line), onLasting: (what) => fired.push(what) });
  p.seen('app', 'config', problem('not_found', { path: 'config.php' }));
  p.seen('app', 'config', problem('not_found', { path: 'config.php' }));
  p.seen('x', 'live', problem('metric_missing', { name: 'A' }), -61 * MIN);
  assert.deepEqual(fired, ['Live values: metric A is missing']);
  clock = 59 * MIN;
  p.check();
  assert.equal(fired.length, 1);
  clock = 60 * MIN;
  p.check();
  p.check();
  assert.deepEqual(fired, ['Live values: metric A is missing', 'Portal configuration: HTTP 404 on config.php']);
  p.observe('app', 'config', []);
  assert.deepEqual(p.list().map((x) => x.what), ['metric A is missing']);
  assert.deepEqual(logs, [
    'Itho data problem (config): HTTP 404 on config.php',
    'Itho data problem (live): metric A is missing',
    'Itho data problem over (config): HTTP 404 on config.php',
  ]);
});

test('a metric that stops arriving is a data problem after an hour: the warning names its value, the trigger fires once, the value stays', async () => {
  const { h, fired, problems } = watched();
  await h.poll();
  assert.equal(h.caps.get('measure_temperature.tank_top'), 54.5);
  h.client.metrics = without(metricsJson(), ['T_BoilTop']);
  for (let i = 0; i < 11; i += 1) {
    h.setNow(h.now() + 5 * MIN);
    await h.poll();
  }
  assert.deepEqual(fired, [], 'a gap under an hour is a glitch');
  assert.doesNotMatch(String(h.status.warning), /changed/);
  h.setNow(h.now() + 5 * MIN);
  await h.poll();
  await h.poll();
  assert.deepEqual(fired, ['Live values: metric T_BoilTop is missing']);
  assert.match(String(h.status.warning), /t:warnings\.changed/);
  assert.equal(h.caps.get('measure_temperature.tank_top'), 54.5);
  assert.equal(h.logs.filter((l) => /^Metric T_BoilTop is not reported/.test(l)).length, 1);
  h.client.metrics = metricsJson();
  await h.poll();
  assert.deepEqual(problems.list(), []);
  assert.doesNotMatch(String(h.status.warning), /changed/);
});

test('a metric this heat pump never reported is no problem, however long it is absent', async () => {
  const { h, fired } = watched();
  h.client.metrics = without(metricsJson(), ['T_Source_S', 'T_Source_R']);
  for (let i = 0; i < 30; i += 1) {
    await h.poll();
    h.setNow(h.now() + 5 * MIN);
  }
  assert.deepEqual(fired, []);
  assert.doesNotMatch(String(h.status.warning), /changed/);
});

test('an exact 0 is no problem, however long it lasts: a sensor that is not fitted, or a counter that restarted', async () => {
  const { h, fired } = watched();
  h.client.metrics = metricsJson({ Electrical_Element_Hours: 40 });
  await h.poll();
  h.client.metrics = metricsJson({ Electrical_Element_Hours: 0 });
  for (let i = 0; i < 25; i += 1) {
    h.setNow(h.now() + 5 * MIN);
    await h.poll();
  }
  assert.deepEqual(fired, []);
  assert.doesNotMatch(String(h.status.warning), /changed/);
});

test('a report category that disappears is a problem at once: efficiency hidden, warning shown', async () => {
  const { h, problems } = watched();
  let categories = [124, 125, 126, 123, 439, 440];
  h.client.report = async () => categories.map((c) => reportOf(c, [['2026-12-13', 100]]));
  await h.controller.pollHistory();
  assert.deepEqual(problems.list(), []);
  categories = categories.filter((c) => c !== 440);
  h.setNow(h.now() + 24 * 60 * MIN); // the daily refresh
  await h.controller.pollHistory();
  assert.deepEqual(problems.list().map((x) => [x.area, x.what]), [['history', 'report category 440 (ground heat returned) is missing']]);
  assert.match(String(h.status.warning), /t:warnings\.changed/);
});

test('a successful renewal ends a login problem, and a lasting one fires the app trigger', async () => {
  let clock = Date.parse('2026-12-14T10:00:00Z');
  const world = ithoWorld({ now: () => clock });
  const core = new AppCore({
    settings: memoryStore(), transport: world.transport, timers: manualTimers(), now: () => clock,
  });
  const fired = [];
  core.on('data_problem', (what) => fired.push(what));
  await core.login(world.credentials());
  clock += 61 * MIN; // the session ran out while Itho's renewal failed
  world.renewMode = 'error500';
  world.loginMode = 'no-token';
  await assert.rejects(core.sessions.renew(), { code: 'login_failed' });
  assert.deepEqual(core.problems.list().map((x) => x.what), ['sso-return: back at the portal without a token']);
  clock += 61 * MIN;
  core.problems.check();
  assert.deepEqual(fired, ['Login: unexpected answer (sso-return: back at the portal without a token)']);
  world.renewMode = 'json-string';
  await core.sessions.renew();
  assert.deepEqual(core.problems.list(), []);
  assert.equal(fired.length, 1);
});

test('a metric that went missing before an app restart is still a data problem an hour after the restart', async () => {
  const { h } = watched();
  await h.poll(); // the tank top is known: 54.5
  const fired = [];
  let restarted = null;
  const problems = new Problems({ now: () => restarted.now(), onLasting: (what) => fired.push(what) });
  restarted = freshAnswers(harness({ from: h, problems })); // the app restarts; the tank top still shows its last value
  await restarted.controller.init();
  restarted.client.metrics = without(metricsJson(), ['T_BoilTop']);
  for (let i = 0; i < 12; i += 1) {
    await restarted.poll();
    restarted.setNow(restarted.now() + 5 * MIN);
  }
  await restarted.poll();
  assert.deepEqual(fired, ['Live values: metric T_BoilTop is missing']);
  restarted.controller.stop();
});

test('when no new values come for over an hour the Itho data problem Flow fires, whether Itho answers with old values or not at all; new values clear it', async () => {
  const { h, fired, problems } = watched({ fresh: false });
  const stale = 'Live values: no new values from Itho for over an hour';
  h.client.metrics = freshAt(h.now());
  await h.poll();
  const lastNew = h.now();
  // Itho keeps answering, with the same old values
  for (let i = 0; i < 12; i += 1) {
    h.setNow(h.now() + 5 * MIN);
    await h.poll();
  }
  assert.deepEqual(fired, [], 'an hour is not over an hour');
  h.setNow(h.now() + 5 * MIN);
  await h.poll();
  assert.deepEqual(fired, [stale]);
  assert.equal(problems.list().find((p) => p.what.startsWith('no new values')).since, lastNew);
  h.client.metrics = freshAt(h.now());
  await h.poll();
  assert.deepEqual(problems.list(), [], 'new values end it');
  // Itho does not answer at all
  h.client.fail = new IthoError(CODES.NETWORK, 'network down');
  for (let i = 0; i < 13; i += 1) {
    h.setNow(h.now() + 5 * MIN);
    await h.poll().catch(() => {});
  }
  assert.deepEqual(fired, [stale, stale]);
});

test('when the fault log has not been checked for 6 hours the Itho data problem Flow fires; a check clears it', async () => {
  const { h, fired, problems } = watched();
  await h.controller.pollFaults();
  const checked = h.now();
  h.client.errorNotifications = async () => {
    throw new IthoError(CODES.NETWORK, 'network down');
  };
  const faults = 'Fault log: the fault log was not checked for 6 hours';
  for (let t = 0; t < 6 * 60; t += 30) {
    h.setNow(checked + t * MIN);
    h.client.metrics = freshAt(h.now());
    await h.controller.pollFaults().catch(() => {});
    await h.poll();
  }
  assert.deepEqual(fired, [], 'not before 6 hours');
  h.setNow(checked + 6 * 60 * MIN);
  h.client.metrics = freshAt(h.now());
  await h.poll();
  assert.deepEqual(fired, [faults]);
  assert.equal(problems.list()[0].since, checked);
  h.client.errorNotifications = async () => structuredClone(h.client.faults);
  await h.controller.pollFaults();
  assert.deepEqual(problems.list(), []);
});

test('a value Itho sends but that is unusable is worded neutrally; "Itho changed something" stays for a missing value', async () => {
  const { h } = watched();
  h.client.metrics = freshAt(h.now());
  await h.poll();
  for (let i = 0; i < 13; i += 1) {
    h.setNow(h.now() + 5 * MIN);
    h.client.metrics = freshAt(h.now(), { T_out: -327.68 }); // the sentinel of a sensor that gives nothing
    await h.poll();
  }
  assert.match(String(h.status.warning), /t:warnings\.unusable/);
  assert.doesNotMatch(String(h.status.warning), /changed/);
  h.client.metrics = without(freshAt(h.now(), { T_out: -327.68 }), ['T_BoilTop']);
  for (let i = 0; i < 13; i += 1) {
    h.setNow(h.now() + 5 * MIN);
    h.client.metrics = without(freshAt(h.now(), { T_out: -327.68 }), ['T_BoilTop']);
    await h.poll();
  }
  assert.match(String(h.status.warning), /t:warnings\.changed.*t:warnings\.unusable|t:warnings\.unusable.*t:warnings\.changed/);
});

test('the English and Dutch texts for an unusable value name the values neutrally', () => {
  const read = (lang) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locales', `${lang}.json`), 'utf8'));
  assert.equal(read('en').warnings.unusable, 'No usable value from Itho for: {values}.');
  assert.equal(read('nl').warnings.unusable, 'Geen bruikbare waarde van Itho voor: {values}.');
});

test('the time of the newest data is kept in memory, not written to the store on every poll', async () => {
  const { h } = watched();
  const writes = [];
  const set = h.adapter.setStoreValue;
  h.adapter.setStoreValue = async (k, v) => {
    writes.push(k);
    return set(k, v);
  };
  h.client.metrics = freshAt(h.now());
  await h.poll();
  assert.equal(h.controller.status().dataAt, h.now());
  assert.equal(h.controller.snapshot().dataAt, h.now());
  assert.ok(!writes.includes('lastDataAt'), writes.join(', '));
});

test('the Itho data problem Flow token and the status page\'s problem lines are in the user\'s language', () => {
  const nl = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locales', 'nl.json'), 'utf8'));
  const t = (key) => key.split('.').reduce((node, part) => node[part], nl); // Homey's __, in Dutch
  let clock = 0;
  const core = new AppCore({
    settings: memoryStore(), transport: ithoWorld({ now: () => clock }).transport, timers: manualTimers(), now: () => clock, t,
  });
  const fired = [];
  core.on('data_problem', (what) => fired.push(what));
  core.problems.seen(DEVICE_ID, 'live', problem('metric_missing', { name: 'T_BoilTop' }));
  core.problems.seen('app', 'login', 'sso-return: back at the portal without a token');
  clock += 61 * MIN;
  core.problems.check();
  assert.deepEqual(fired, [
    'Actuele waarden: meetwaarde T_BoilTop ontbreekt',
    'Inloggen: onverwacht antwoord (sso-return: back at the portal without a token)',
  ]);
  const report = statusReport({
    app: core.status(), heatPumps: [], nowMs: clock, timeZone: TZ, language: 'nl', version: '1.0.0',
  });
  assert.deepEqual(report.problems.map((p) => p.text), [
    'meetwaarde T_BoilTop ontbreekt',
    'onverwacht antwoord (sso-return: back at the portal without a token)',
  ]);
  assert.match(report.text, /metric T_BoilTop is missing/, 'the diagnostics stay in English, for the issue tracker');
});

test('a sensor that worked and now sends an exact 0, and a counter that stays lower, are a problem after an hour', async () => {
  const { h, problems, fired } = watched();
  await h.poll();
  const tank = h.caps.get('measure_temperature.tank_top');
  const heating = h.caps.get('meter_power.heating');
  h.client.metrics = metricsJson({ T_BoilTop: 0, kWhCH: heating * 0.6 });
  for (let i = 0; i < 13; i += 1) {
    h.setNow(h.now() + 5 * MIN);
    await h.poll();
  }
  assert.deepEqual([h.caps.get('measure_temperature.tank_top'), h.caps.get('meter_power.heating')], [tank, heating], 'the last good values stay');
  assert.deepEqual([problems.list().length, fired.length], [2, 2]);
  assert.match(String(h.status.warning), /warnings\.unusable/);
});

test('after a repair every clock starts again: the time without a login is no data problem', async () => {
  const { h, problems, fired } = watched();
  await h.poll();
  await h.controller.pollFaults();
  await h.controller.pauseForLogin();
  h.setNow(h.now() + 20 * 60 * MIN);
  await h.controller.resume();
  h.client.metrics = without(metricsJson(), ['T_BoilTop']);
  await h.poll();
  await h.controller.onMetricsError(Object.assign(new Error('x'), { code: 'network_error' }));
  assert.deepEqual([problems.list(), fired], [[], []]);
  h.setNow(h.now() + 61 * MIN);
  await h.poll();
  assert.equal(fired.length, 1, 'still missing an hour later');
  h.controller.stop();
});

test('a mode, compressor or heater flag that is gone after a restart is a problem an hour later', async () => {
  const first = watched();
  await first.h.poll();
  let again = null;
  const problems = new Problems({ now: () => again.now() });
  again = freshAnswers(harness({ from: first.h, problems }));
  await again.controller.init();
  again.client.metrics = without(metricsJson(), ['DhwMode', 'ComprCH', 'ElemCH']);
  for (let i = 0; i < 14; i += 1) {
    again.setNow(again.now() + 5 * MIN);
    await again.poll();
  }
  again.controller.stop();
  assert.deepEqual(problems.list().map(({ what }) => what).sort(), ['ComprCH', 'DhwMode', 'ElemCH'].map((name) => `metric ${name} is missing`));
});

test('one history answer that cannot be read is over with the next good one', async () => {
  const { h, problems, fired } = watched();
  let bad = false;
  h.client.report = async () => (bad ? { error: 'x' } : fixture('report-day.json'));
  await h.controller.pollHistory();
  bad = true;
  h.setNow(h.now() + 2 * MIN);
  await assert.rejects(h.controller.pollHistory());
  assert.match(String(h.status.warning), /warnings\.changed/);
  bad = false;
  h.setNow(h.now() + 2 * MIN);
  await h.controller.pollHistory();
  h.setNow(h.now() + 61 * MIN);
  problems.check();
  assert.deepEqual([problems.list(), fired], [[], []]);
  assert.doesNotMatch(String(h.status.warning), /warnings\.changed/);
});

test('three days without a login are no stalled history', async () => {
  const { h, problems } = watched();
  h.client.report = async () => {
    throw new Error('network');
  };
  await assert.rejects(h.controller.pollHistory());
  await h.controller.pauseForLogin();
  h.setNow(h.now() + 3 * 24 * 60 * MIN);
  await h.controller.resume();
  await assert.rejects(h.controller.pollHistory());
  h.controller.stop();
  assert.deepEqual(problems.list(), []);
});

test('a heat pump deleted while it becomes available again starts nothing', async () => {
  const { h } = watched();
  await h.controller.pauseForLogin();
  let go;
  h.adapter.setAvailable = () => new Promise((resolve) => {
    go = resolve;
  });
  const resumed = h.controller.resume();
  h.controller.stop();
  go();
  await resumed;
  assert.deepEqual([h.controller.faultsPoller.running, h.controller.historyPoller.running], [false, false]);
});

test('a counter that went backwards gives no invented energy in the widget', async () => {
  const { h } = watched();
  h.client.metrics = metricsJson({ kWhCH: 1000 });
  await h.poll();
  h.client.metrics = metricsJson({ kWhCH: 612 });
  await h.poll();
  assert.equal(h.caps.get('meter_power.heating'), 1000);
  assert.equal(h.controller.snapshot().values['meter_power.heating'], null);
  assert.equal(typeof h.controller.snapshot().values['meter_power.hot_water'], 'number');
});
