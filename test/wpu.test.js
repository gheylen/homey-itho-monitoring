'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CAPABILITIES } = require('../lib/capabilities');
const { energySteps } = require('../lib/energy');
const { Poller } = require('../lib/poller');
const { Problems } = require('../lib/problems');
const { AppCore } = require('../lib/core');
const { IthoError, CODES } = require('../lib/errors');
const { zonedTimeToUtc } = require('../lib/time');
const {
  DEVICE_ID, TZ, fixture, harness, ithoWorld, manualTimers, memoryStore, metricsJson, reportOf,
} = require('./helpers');

test('first poll sets capabilities and fires no change triggers', async () => {
  const h = harness();
  await h.poll();
  assert.equal(h.caps.get('measure_temperature.tank_top'), 54.5);
  assert.equal(h.caps.get('itho_mode'), 'standby');
  assert.equal(h.caps.get('itho_compressor'), false);
  assert.equal(h.caps.get('measure_temperature.room'), 22);
  assert.equal(h.caps.get('meter_power.heating'), 1200);
  assert.equal(h.caps.get('meter_power'), 1200 + 800 + 300 + 20);
  assert.deepEqual(h.triggers, []);
});

test('mode and compressor changes fire with tokens', async () => {
  const h = harness();
  await h.poll();
  h.client.metrics = metricsJson({ DhwMode: 1, ComprDHW: 1 });
  await h.poll();
  assert.deepEqual(h.triggers.filter((t) => !['tank_top_below', 'temperature_changed'].includes(t.card)), [
    { card: 'mode_changed', tokens: { mode: 't:mode.hot_water' }, state: { mode: 'hot_water' } },
    { card: 'compressor_changed', tokens: { running: true }, state: { running: true } },
  ]);
  h.triggers.length = 0;
  await h.poll();
  assert.deepEqual(h.triggers, []);
});

test('tank top change fires tank_top_below with previous and current', async () => {
  const h = harness();
  await h.poll();
  h.client.metrics = metricsJson({ T_BoilTop: 44.5 });
  await h.poll();
  assert.deepEqual(h.triggers.filter((t) => t.card === 'tank_top_below'), [
    { card: 'tank_top_below', tokens: { temperature: 44.5 }, state: { previous: 54.5, current: 44.5 } },
  ]);
});

const MINUTE = 60 * 1000;
/** An answer whose values are all from `ms`. */
function metricsAt(ms, overrides = {}) {
  const json = metricsJson(overrides);
  for (const m of json.results[DEVICE_ID].metrics) m.timeStamp = ms;
  return json;
}

test('hot_water_low fires once per day inside the window', async () => {
  const h = harness({ settings: { hw_low_threshold: 45, hw_window_start: 17, hw_window_end: 22 } });
  h.setNow(zonedTimeToUtc({
    year: 2026, month: 12, day: 14, hour: 16, minute: 50,
  }, TZ));
  h.client.metrics = metricsAt(h.now() - MINUTE, { T_BoilTop: 41 });
  await h.poll();
  assert.deepEqual(h.cards(), []);
  h.setNow(zonedTimeToUtc({
    year: 2026, month: 12, day: 14, hour: 17, minute: 5,
  }, TZ));
  h.client.metrics = metricsAt(h.now() - MINUTE, { T_BoilTop: 41 });
  await h.poll();
  assert.deepEqual(h.cards(), ['hot_water_low']);
  assert.deepEqual(h.triggers[0].tokens, { temperature: 41 });
  h.setNow(zonedTimeToUtc({
    year: 2026, month: 12, day: 14, hour: 19,
  }, TZ));
  h.client.metrics = metricsAt(h.now() - MINUTE, { T_BoilTop: 41 });
  await h.poll();
  assert.deepEqual(h.cards(), ['hot_water_low']);
  h.setNow(zonedTimeToUtc({
    year: 2026, month: 12, day: 15, hour: 17, minute: 30,
  }, TZ));
  h.client.metrics = metricsAt(h.now() - MINUTE, { T_BoilTop: 41 });
  await h.poll();
  assert.deepEqual(h.cards(), ['hot_water_low', 'hot_water_low']);
});

test('hot_water_low does not fire on an old tank temperature, and still fires once a fresh one comes in the same window', async () => {
  const h = harness({
    settings: { hw_low_threshold: 45, hw_window_start: 17, hw_window_end: 22 },
    now: zonedTimeToUtc({
      year: 2026, month: 12, day: 14, hour: 18,
    }, TZ),
  });
  h.client.metrics = metricsAt(h.now() - 9 * 60 * MINUTE, { T_BoilTop: 35 });
  await h.poll();
  assert.deepEqual(h.cards(), []);
  h.client.metrics = metricsAt(h.now() - MINUTE, { T_BoilTop: 35 });
  await h.poll();
  assert.deepEqual(h.cards(), ['hot_water_low']);
});

test('backup heater hours follow a restart of the counters, also while one circuit stays at 0', async () => {
  const h = harness();
  const hours = async (heating, hotWater) => {
    h.client.metrics = metricsJson({ Electrical_Element_Hours: heating, DHW_Electrical_Element_Hours: hotWater });
    await h.poll();
    return h.caps.get('itho_backup_heater_hours');
  };
  assert.equal(await hours(50, 100), 150);
  assert.equal(await hours(0, 100), 150, 'a lone 0 is a glitch');
  assert.equal(await hours(0, 3), 3, 'both restarted');
  assert.equal(await hours(0, 40), 40);
});

test('after a restart the widgets and the status page know how old the shown values are, before Itho answers', async () => {
  const h = harness();
  const at = h.now() - MINUTE;
  h.client.metrics = metricsAt(at);
  await h.poll();
  const restarted = harness({ from: h });
  restarted.setNow(at + 2 * 24 * 60 * MINUTE);
  assert.equal(restarted.controller.snapshot().dataAt, at);
  assert.equal(restarted.controller.status().dataAt, at);
});

test('missing metrics leave capabilities untouched', async () => {
  const h = harness();
  h.client.metrics = { results: { [DEVICE_ID]: { metrics: [{ name: 'T_out', timeStamp: 1, value: 3.5 }] } } };
  await h.poll();
  assert.equal(h.caps.get('measure_temperature.outdoor'), 3.5);
  assert.equal(h.caps.get('itho_mode'), null);
  assert.equal(h.caps.get('measure_temperature.tank_top'), null);
});

test('garbage values keep the old value and are logged once per problem', async () => {
  const h = harness();
  await h.poll();
  h.client.metrics = metricsJson({ T_BoilTop: -327.68, OT_Room: 0, DhwMode: 7 });
  await h.poll();
  await h.poll();
  assert.equal(h.caps.get('measure_temperature.tank_top'), 54.5);
  assert.equal(h.caps.get('measure_temperature.room'), 22);
  assert.equal(h.caps.get('itho_mode'), 'standby');
  for (const name of ['T_BoilTop', 'OT_Room', 'DhwMode']) {
    assert.equal(h.logs.filter((l) => l.startsWith(`Metric ${name} `)).length, 1, name);
  }
  // fine again, then broken again: logged again
  h.client.metrics = metricsJson();
  await h.poll();
  h.client.metrics = metricsJson({ T_BoilTop: null });
  await h.poll();
  assert.equal(h.logs.filter((l) => l.startsWith('Metric T_BoilTop ')).length, 2);
});

test('energy counters: a small drop is ignored, a reset is taken, the total follows', async () => {
  const h = harness();
  await h.poll();
  h.client.metrics = metricsJson({ kWhCH: 1199 });
  await h.poll();
  assert.equal(h.caps.get('meter_power.heating'), 1200);
  assert.equal(h.caps.get('meter_power'), 2320);
  h.client.metrics = metricsJson({ kWhCH: 1208 });
  await h.poll();
  assert.equal(h.caps.get('meter_power'), 2328);
  h.client.metrics = metricsJson({ kWhCH: 3, kWhDHW: 'x' });
  await h.poll();
  assert.equal(h.caps.get('meter_power.heating'), 3);
  assert.equal(h.caps.get('meter_power.hot_water'), 800);
  assert.equal(h.caps.get('meter_power'), 3 + 800 + 300 + 20);
});

test('init migrates a device from an older capability set', async () => {
  const h = harness({ capabilities: ['itho_mode', 'measure_temperature', 'itho_kwh_heating'] });
  await h.controller.init();
  assert.deepEqual([...h.caps.keys()].sort(), [...CAPABILITIES].sort());
  assert.ok(h.logs.includes('Removed capability itho_kwh_heating'));
  // the main measure_temperature would give the heat pump's zone the living room's temperature
  assert.equal(h.caps.has('measure_temperature'), false);
  assert.ok(h.caps.has('measure_temperature.room'));
  assert.ok(h.logs.includes('Removed capability measure_temperature'));
  h.controller.stop();
});

test('alarm_generic is on while the newest fault day is today, and off two days later', async () => {
  const h = harness();
  await h.controller.pollFaults();
  assert.equal(h.caps.get('alarm_generic'), false);
  h.setNow(zonedTimeToUtc({
    year: 2026, month: 8, day: 19, hour: 9,
  }, TZ));
  await h.controller.pollFaults();
  assert.equal(h.caps.get('alarm_generic'), true);
  h.setNow(zonedTimeToUtc({
    year: 2026, month: 8, day: 21, hour: 0, minute: 30,
  }, TZ));
  await h.controller.pollFaults();
  assert.equal(h.caps.get('alarm_generic'), false);
});

test('one transient error keeps the device available; the second marks it unavailable', async () => {
  const h = harness();
  h.client.fail = new IthoError(CODES.NETWORK, 'Network error on POST x/y: ETIMEDOUT', { transient: true });
  await assert.rejects(h.poll());
  assert.equal(h.status.available, true);
  await assert.rejects(h.poll());
  assert.equal(h.status.available, false);
  assert.equal(h.status.message, 't:errors.network_error t:next.device');
  h.client.fail = null;
  await h.poll();
  assert.equal(h.status.available, true);
});

test('login expired: unavailable with the repair message, polling stopped', async () => {
  const h = harness();
  h.controller.start();
  assert.ok(h.controller.faultsPoller.running);
  h.client.fail = new IthoError(CODES.LOGIN_EXPIRED, 'session renewal rejected: HTTP 401');
  await assert.rejects(h.poll());
  assert.equal(h.status.available, false);
  assert.equal(h.status.message, 't:errors.login_expired');
  assert.equal(h.controller.faultsPoller.running, false);
  assert.equal(h.controller.historyPoller.running, false);
});

test('init while the login is expired does not poll', async () => {
  const h = harness({ capabilities: ['itho_mode'] });
  h.expire();
  await h.controller.init();
  assert.equal(h.status.message, 't:errors.login_expired');
  assert.equal(h.controller.faultsPoller.running, false);
  // missing capabilities were added
  assert.ok(h.caps.has('meter_power.standby'));
  await assert.rejects(h.controller.refreshNow(), /t:errors.login_expired/);
});

test('faults: first fetch seeds silently, a later new episode fires once', async () => {
  const h = harness();
  await h.controller.pollFaults();
  assert.deepEqual(h.triggers, []);
  assert.equal(h.caps.get('itho_last_fault'), '1 - Buitentemperatuur sensor defect, 19 Aug 2026');
  // a new code-36 day, 42 days after its last one (2026-07-14 → 2026-08-25 is >14 quiet days), the newest of all
  h.client.faults[3].timeStamps.push('2026-08-24T22:00:00Z');
  await h.controller.pollFaults();
  assert.deepEqual(h.triggers, [{
    card: 'fault_logged',
    tokens: { code: 36, description: '36 - OpenTherm communicatie fout', date: '25 Aug 2026' },
    state: {},
  }]);
  await h.controller.pollFaults();
  assert.equal(h.triggers.length, 1);
  assert.equal(h.caps.get('itho_last_fault'), '36 - OpenTherm communicatie fout, 25 Aug 2026');
});

test('faults: a failed first fetch does not seed; the next success seeds without firing', async () => {
  const h = harness();
  h.client.fail = new IthoError(CODES.HTTP, 'errornotifications: HTTP 502', { transient: true });
  await assert.rejects(h.controller.pollFaults());
  assert.equal(h.store.get('faults'), null);
  h.client.fail = null;
  await h.controller.pollFaults();
  assert.deepEqual(h.triggers, []);
  assert.ok(h.store.get('faults').codes);
});

test('faults: a code that returns within 14 days does not fire again', async () => {
  const h = harness();
  await h.controller.pollFaults();
  h.client.faults[3].timeStamps.push('2026-07-23T22:00:00Z'); // 10 days after 2026-07-14
  await h.controller.pollFaults();
  assert.deepEqual(h.triggers, []);
});

test('poller backs off on failure and never overlaps or reschedules after stop', async () => {
  const timers = manualTimers();
  let fail = true;
  let runs = 0;
  const p = new Poller({
    intervalMs: () => 5 * 60 * 1000,
    maxBackoffMs: 30 * 60 * 1000,
    timers,
    run: async () => {
      runs += 1;
      if (fail) throw new Error('x');
    },
  });
  p.start(0);
  await assert.rejects(p.trigger());
  assert.deepEqual(timers.delays(), [10 * 60 * 1000]);
  await assert.rejects(p.trigger());
  assert.deepEqual(timers.delays(), [20 * 60 * 1000]);
  await assert.rejects(p.trigger());
  await assert.rejects(p.trigger());
  assert.deepEqual(timers.delays(), [30 * 60 * 1000]);
  fail = false;
  await p.trigger();
  assert.deepEqual(timers.delays(), [5 * 60 * 1000]);
  const a = p.trigger();
  const b = p.trigger();
  await Promise.all([a, b]);
  assert.equal(runs, 6);
  p.stop();
  assert.deepEqual(timers.delays(), []);
  await p.trigger();
  assert.deepEqual(timers.delays(), []);
});

test('poller: a restart while a run is in flight queues one run, never a second loop', async () => {
  const timers = manualTimers();
  const flush = () => new Promise((resolve) => {
    setImmediate(resolve);
  });
  let active = 0;
  let maxActive = 0;
  let runs = 0;
  let release = null;
  const p = new Poller({
    intervalMs: () => 60 * 1000,
    timers,
    run: async () => {
      runs += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => {
        release = resolve;
      });
      active -= 1;
    },
  });
  const fire = () => {
    const [id, timer] = [...timers.pending.entries()][0];
    timers.pending.delete(id);
    timer.fn();
  };
  p.start(0);
  fire();
  p.stop();
  p.start(0);
  fire();
  assert.equal(runs, 1);
  release();
  await flush();
  assert.deepEqual(timers.delays(), [0]);
  fire();
  assert.equal(runs, 2);
  release();
  await flush();
  assert.equal(maxActive, 1);
  assert.deepEqual(timers.delays(), [60 * 1000]);
  p.stop();
});

test('kWh history: backfill year by year until an empty year, then nothing until tomorrow', async () => {
  const h = harness();
  const requests = [];
  h.client.report = async (id, opts) => {
    requests.push(opts);
    // the answer depends on the window; an Avg retry of a window gets the same answer as its Max request
    const window = requests.filter((r) => r.logTypeId === 3).length;
    if (window === 1) return [reportOf(124, [['2026-12-13', 1196], ['2026-12-14', 1200]]), reportOf(125, [['2026-12-14', 800]])];
    if (window === 2) return [reportOf(124, [['2025-12-01', 1500]])];
    return [reportOf(124, [])];
  };
  await h.controller.pollHistory();
  await h.controller.pollHistory();
  await h.controller.pollHistory();
  await h.controller.pollHistory();
  const max = requests.filter((r) => r.logTypeId === 3);
  assert.equal(max.length, 3);
  assert.ok(requests.every((r) => r.takeMinutes === 525600));
  assert.equal(max[0].start - max[1].start, 365 * 24 * 3600e3);
  const history = h.store.get('kwhHistory');
  assert.equal(history.backfill.done, true);
  assert.deepEqual(history.days['2026-12-14'], [1200, 800, null, null, null, null]);
  assert.deepEqual(Object.keys(history.days).sort(), ['2025-12-01', '2026-12-13', '2026-12-14']);
  assert.equal(h.controller.historyPoller.nextDelay(), 60 * 60 * 1000);
});

test('widget tracking: data age, kWh baseline of the day, hot-water run', async () => {
  const h = harness();
  await h.poll();
  assert.equal(h.controller.status().dataAt, 1797245946596);
  assert.deepEqual(h.store.get('kwhBaseline').values, [1200, 800, 300, 20]);
  assert.equal(h.store.get('hwRun').running, false);
  h.client.metrics = metricsJson({ DhwMode: 1, kWhDHW: 2212 });
  await h.poll();
  assert.equal(h.store.get('hwRun').running, true);
  assert.deepEqual(h.store.get('kwhBaseline').values, [1200, 800, 300, 20]);
  const snap = h.controller.snapshot();
  assert.equal(snap.values.itho_mode, 'hot_water');
  assert.equal(snap.settings.hw_low_threshold, 40);
  assert.equal(snap.timeZone, TZ);
});

test('kWh counters come from Max (logTypeId=3); a category Max lacks falls back to Avg once, with one warning', async () => {
  const h = harness();
  const full = [reportOf(124, [['2026-12-13', 1196], ['2026-12-14', 1200]]), reportOf(125, [['2026-12-13', 799], ['2026-12-14', 800]]),
    reportOf(126, [['2026-12-13', 300], ['2026-12-14', 300]]), reportOf(123, [['2026-12-13', 20], ['2026-12-14', 20]]),
    reportOf(439, [['2026-12-13', 8.49], ['2026-12-14', 8.5]]), reportOf(440, [['2026-12-13', 3.2], ['2026-12-14', 3.2]])];
  const types = [];
  h.client.report = async (id, opts) => {
    types.push(opts.logTypeId);
    return opts.logTypeId === 3 ? full.filter((s) => s.dataCategory !== 126) : full;
  };
  await h.controller.pollHistory();
  assert.deepEqual(types, [3, 2]);
  assert.deepEqual(h.store.get('kwhHistory').days['2026-12-14'], [1200, 800, 300, 20, 8.5, 3.2]);
  await h.controller.pollHistory();
  assert.deepEqual(types, [3, 2, 3, 2]);
  const warnings = h.logs.filter((l) => /^Warning: .*category 126 \(cooling\).*logTypeId=2 \(Avg\)/.test(l));
  assert.equal(warnings.length, 1);
  assert.ok(h.logs.some((l) => /^kWh history backfill from \d{4}-\d{2}-\d{2}: 2 day\(s\); counters from logTypeId=3 \(Max\), cooling from logTypeId=2 \(Avg\)$/.test(l)));

  const max = harness();
  const maxTypes = [];
  max.client.report = async (id, opts) => {
    maxTypes.push(opts.logTypeId);
    return full;
  };
  await max.controller.pollHistory();
  assert.deepEqual(maxTypes, [3]);
  assert.ok(max.logs.some((l) => /: 2 day\(s\); counters from logTypeId=3 \(Max\)$/.test(l)));
});

test('a refusal by Itho is a failed poll like any other: unavailable after two, with the refusal as the reason', async () => {
  const h = harness();
  h.client.fail = new IthoError(CODES.AUTH_REJECTED, 'latestmetrics: HTTP 401 on a session from a fresh login: refused by Itho', { status: 401, transient: true });
  await assert.rejects(h.poll());
  assert.equal(h.status.available, true);
  await assert.rejects(h.poll());
  assert.equal(h.status.available, false);
  assert.equal(h.status.message, 't:errors.auth_rejected t:next.device');
});

test('the fault alarm is on while the newest fault day is today or yesterday', async () => {
  const h = harness();
  const at = (month, day, hour) => zonedTimeToUtc({
    year: 2026, month, day, hour,
  }, TZ);
  h.setNow(at(8, 20, 9)); // the fixture's newest fault day is 2026-08-19
  await h.controller.pollFaults();
  assert.equal(h.caps.get('alarm_generic'), true);
  h.setNow(at(8, 21, 9));
  await h.controller.pollFaults();
  assert.equal(h.caps.get('alarm_generic'), false);
});

test('a warning shows while the data is older than 60 minutes, and clears with fresh data', async () => {
  const h = harness();
  const fresh = 1797245946596 + 10 * 60 * 1000;
  h.setNow(fresh);
  await h.poll();
  assert.equal(h.status.warning, null);
  h.setNow(fresh + 2 * 3600e3);
  await h.poll();
  assert.equal(h.status.warning, 't:warnings.stale');
  h.setNow(fresh);
  await h.poll();
  assert.equal(h.status.warning, null);
});

/** Run the one pending timer with this delay (manualTimers). */
async function fire(timers, ms) {
  const entry = [...timers.pending.entries()].find(([, t]) => t.ms === ms);
  assert.ok(entry, `no timer of ${ms} ms; pending: ${timers.delays().join(', ')}`);
  timers.pending.delete(entry[0]);
  entry[1].fn();
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
}

test('the fault check runs at once on add and at app start; alarm and last fault are never left empty', async () => {
  const h = harness();
  h.adapter.language = () => 'nl';
  await h.controller.init();
  await fire(h.adapter.timers, 0);
  assert.equal(h.caps.get('itho_last_fault'), '1 - Buitentemperatuur sensor defect, 19 aug 2026');
  assert.equal(h.caps.get('alarm_generic'), false);
  assert.deepEqual(h.triggers, []);
  assert.ok(h.logs.some((l) => /^Fault check: 4 fault code\(s\) in Itho's log, newest 2026-08-19, alarm off$/.test(l)), h.logs.join('\n'));
  h.controller.stop();

  // an empty log reads "No faults", the alarm off
  const empty = harness();
  empty.client.faults = [];
  await empty.controller.pollFaults();
  assert.equal(empty.caps.get('itho_last_fault'), 't:fault.none');
  assert.equal(empty.caps.get('alarm_generic'), false);
});

test('a failed first fault check is retried in 2 minutes, not after the hourly interval', async () => {
  const h = harness();
  h.client.fail = new IthoError(CODES.HTTP, 'errornotifications: HTTP 502', { transient: true });
  h.controller.faultsPoller.start(0);
  await fire(h.adapter.timers, 0);
  assert.equal(h.caps.get('alarm_generic'), null);
  h.client.fail = null;
  await fire(h.adapter.timers, 4 * 60 * 1000); // 2 minutes, doubled once by the back-off
  assert.equal(h.caps.get('alarm_generic'), false);
  assert.deepEqual(h.adapter.timers.delays(), [60 * 60 * 1000]);
  h.controller.stop();
});

test('temperature_changed fires per changed temperature, with the sensor in its state', async () => {
  const h = harness();
  await h.poll();
  h.client.metrics = metricsJson({ OT_Room: 21.5, T_out: 6.5, T_BoilDwn: 50 });
  await h.poll();
  assert.deepEqual(h.triggers.filter((t) => t.card === 'temperature_changed'), [
    { card: 'temperature_changed', tokens: { temperature: 21.5 }, state: { sensor: 'room' } },
    { card: 'temperature_changed', tokens: { temperature: 50 }, state: { sensor: 'tank_bottom' } },
  ]);
});

test('a store write that fails does not stop the triggers of that poll', async () => {
  const h = harness();
  await h.poll();
  h.adapter.setStoreValue = async () => {
    throw new Error('the store is full');
  };
  h.client.metrics = metricsJson({ DhwMode: 1, P_Sens: 0.6 }); // hot water now, and the pressure below 1.0 bar
  await h.poll();
  assert.ok(h.cards().includes('mode_changed'), h.cards().join(', '));
  assert.ok(h.cards().includes('water_pressure_low'), h.cards().join(', '));
  assert.equal(h.caps.get('itho_mode'), 'hot_water');
  assert.ok(h.logs.some((l) => /the store is full/.test(l)), 'the failed write is logged');
});

test('an empty metrics list (Itho maintenance) is a failed poll: unavailable after two, values kept, nothing fires', async () => {
  const h = harness();
  await h.poll();
  const fired = h.triggers.length;
  h.client.metrics = { results: { [DEVICE_ID]: { metrics: [] } } };
  await h.poll();
  assert.equal(h.status.available, true);
  await h.poll();
  assert.equal(h.status.available, false);
  assert.equal(h.caps.get('measure_temperature.tank_top'), 54.5);
  assert.equal(h.caps.get('meter_power.heating'), 1200);
  assert.equal(h.triggers.length, fired);
  h.client.metrics = metricsJson();
  await h.poll();
  assert.equal(h.status.available, true);
});

test('a counter reading of exactly 0 is a glitch, not a reset: no meter drop, no kWh spike, no backup-heater start', async () => {
  const h = harness();
  h.client.metrics = metricsJson({ Electrical_Element_Starts: 5, Electrical_Element_Hours: 12 });
  await h.poll();
  const total = h.caps.get('meter_power');
  h.client.metrics = metricsJson({ kWhCH: 0, Electrical_Element_Starts: 0, Electrical_Element_Hours: 0 });
  await h.poll();
  assert.equal(h.caps.get('meter_power.heating'), 1200);
  assert.equal(h.caps.get('meter_power'), total);
  assert.equal(h.caps.get('itho_backup_heater_hours'), 12);
  h.client.metrics = metricsJson({ Electrical_Element_Starts: 5, Electrical_Element_Hours: 12 });
  await h.poll();
  assert.deepEqual(h.triggers.filter((t) => t.card === 'backup_heater_started'), []);

  // a stored day with a 0 counter does not book the whole counter on the next day
  const steps = energySteps([
    { label: '2026-12-10', values: [800, 1, 1, 1] },
    { label: '2026-12-11', values: [0, 1, 1, 1] },
    { label: '2026-12-12', values: [804, 1, 1, 1] },
  ]).filter((s) => s.category === 0);
  assert.ok(steps.every((s) => s.kwh <= 4), JSON.stringify(steps));
});

test('a heat pump paired with the old capability id gets itho_efficiency on start, with the last value carried over', async () => {
  const h = harness({ capabilities: [...CAPABILITIES.filter((c) => c !== 'itho_efficiency'), 'itho_scop'] });
  h.caps.set('itho_scop', 4.2);
  await h.controller.init();
  assert.equal(h.caps.has('itho_scop'), false);
  assert.equal(h.caps.get('itho_efficiency'), 4.2);
});

test('the water pressure limit stored under its old setting id is carried over once; a later change of the new setting stays', async () => {
  const settings = { wp_low_threshold: 1.5 };
  const h = harness({ settings });
  await h.controller.init();
  assert.equal(settings.water_pressure_low, 1.5);
  assert.equal(h.controller.settings().water_pressure_low, 1.5);
  settings.water_pressure_low = 1.0; // the user changes it
  const restarted = harness({ settings, from: h });
  await restarted.controller.init();
  assert.equal(settings.water_pressure_low, 1.0);
  assert.equal(restarted.controller.settings().water_pressure_low, 1.0);
});

/** A promise and its resolve, for a request that answers when the test says so. */
function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test('a heat pump deleted while its history request runs records no data problem, so no Itho data problem Flow fires an hour later', async () => {
  let clock = Date.parse('2026-12-14T11:00:00Z');
  const fired = [];
  const problems = new Problems({ now: () => clock, onLasting: (what) => fired.push(what) });
  const h = harness({ problems, now: clock });
  const answer = deferred();
  let calls = 0;
  // an answer without the ground-loop series: a history problem, for a heat pump that still exists
  const partial = () => [124, 125, 126, 123].map((c) => reportOf(c, [['2026-12-14', c]]));
  h.client.report = async () => {
    calls += 1;
    return calls === 1 ? answer.promise : partial();
  };
  const running = h.controller.pollHistory();
  h.controller.stop(); // the device is deleted (lib/core.js remove forgets its problems)
  problems.forget(DEVICE_ID);
  answer.resolve(partial());
  await running.catch(() => {});
  assert.deepEqual(problems.list(), []);
  clock += 2 * 60 * 60 * 1000;
  problems.check();
  assert.deepEqual(fired, []);
});

test('a heat pump removed while the shared metrics poll runs gets nothing from that poll', async () => {
  const world = ithoWorld();
  const gate = deferred();
  const transport = async (req) => {
    if (req.url.includes('/latestmetrics')) await gate.promise;
    return world.transport(req);
  };
  const core = new AppCore({
    settings: memoryStore(), transport, timers: manualTimers(), now: Date.now,
  });
  await core.login(world.credentials());
  const delivered = [];
  core.attach(DEVICE_ID, { onMetrics: () => delivered.push('metrics'), onMetricsError: () => delivered.push('error') });
  const poll = core.pollMetrics();
  await new Promise((r) => {
    setImmediate(r);
  });
  core.remove(DEVICE_ID);
  gate.resolve();
  await poll.catch(() => {});
  assert.deepEqual(delivered, []);
  core.stop();
});

test('a heat pump deleted while its fault log request runs fires no fault trigger', async () => {
  const h = harness();
  await h.controller.pollFaults(); // seeded
  const answer = deferred();
  h.client.errorNotifications = () => answer.promise;
  const running = h.controller.pollFaults();
  h.controller.stop();
  const today = new Date(h.now()).toISOString().slice(0, 10);
  answer.resolve([...fixture('errornotifications.json'), { code: 77, description: '77 - Test', timeStamps: [`${today}T08:00:00Z`] }]);
  await running;
  assert.deepEqual(h.cards().filter((c) => c === 'fault_logged'), []);
});

test('the read-now Flow action gives up with a clear error when the poll does not finish', async () => {
  const h = harness();
  h.controller.requestMetrics = () => new Promise(() => {}); // a poll that never ends
  const asked = h.controller.refreshNow();
  const deadline = [...h.adapter.timers.pending.values()].find((t) => !t.interval);
  assert.ok(deadline && deadline.ms <= 5 * 60 * 1000, 'a deadline is set');
  deadline.fn();
  await assert.rejects(asked, { message: 't:errors.network_error t:next.device' });
});

test('a device update Homey refuses is logged once and does not stop the poll', async () => {
  const h = harness();
  h.adapter.setAvailable = async () => {
    throw new Error('device gone');
  };
  await h.poll();
  assert.equal(h.logs.filter((line) => line === 'Could not mark the heat pump available: device gone').length, 1, h.logs.join('\n'));
  assert.notEqual(h.caps.get('measure_temperature.tank_top'), undefined, 'the values still arrive');
});

test('an unavailable heat pump shows a server message fit to show next to the error, as pairing does', async () => {
  const h = harness();
  h.client.fail = new IthoError(CODES.LOGIN_FAILED, 'login page: HTTP 503', { transient: true, detail: 'Onderhoud tot 23:00' });
  await assert.rejects(h.poll());
  await assert.rejects(h.poll());
  assert.equal(h.status.message, 't:errors.login_failed t:next.device (Onderhoud tot 23:00)');
});

test('poller: a start during a run that ends first keeps the delay it asked for', async () => {
  const timers = manualTimers();
  let release = null;
  const p = new Poller({
    intervalMs: () => 5 * 60 * 1000,
    timers,
    run: () => new Promise((resolve) => {
      release = resolve;
    }),
  });
  p.start(0);
  const run = p.trigger();
  p.start(1000);
  release();
  await run;
  assert.deepEqual(timers.delays(), [1000]);
  p.stop();
});
