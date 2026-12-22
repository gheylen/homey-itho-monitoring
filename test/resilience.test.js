'use strict';

/*
 * Outages and odd nights, on one fake clock for the app, the renewal and
 * the heat pump. Each scenario must end recovered by itself, with no login
 * storm and no duplicate notification (a login_expired event is what
 * sends the timeline notification, so there must be none).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { AppCore } = require('../lib/core');
const { kwhToday, updateDayBaseline } = require('../lib/energy');
const { CODES, IthoError } = require('../lib/errors');
const { hasRecentFault, parseFaults } = require('../lib/faults');
const { checkHotWaterLow } = require('../lib/hotwater');
const { WpuController } = require('../lib/wpu');
const { zonedTimeToUtc } = require('../lib/time');
const {
  APP_ID, CONFIG_URL, DEVICE_ID, TZ, clockTimers, deviceAdapter, ithoWorld, manualTimers, memoryStore, reportOf,
} = require('./helpers');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** The app and one heat pump against the fake Itho, with a switch for outages. */
function scenario({ settings = {} } = {}) {
  const timers = clockTimers(Date.parse('2026-12-14T09:00:00Z'));
  const world = ithoWorld({ now: timers.now, freshMetrics: true });
  const net = { outage: null };
  const transport = async (req) => {
    if (net.outage === 'network') throw new IthoError(CODES.NETWORK, 'Network error on request: ENOTFOUND', { transient: true });
    if (net.outage === '5xx') return { status: 503, body: '<html>down</html>' };
    if (net.outage === 'config' && req.url === CONFIG_URL) throw new IthoError(CODES.NETWORK, 'Network error on config: ECONNREFUSED', { transient: true });
    return world.transport(req);
  };
  const logs = [];
  const store = memoryStore(typeof settings === 'function' ? settings(world) : settings);
  const core = new AppCore({
    settings: store, transport, log: (line) => logs.push(line), timers, now: timers.now,
  });
  const expired = [];
  core.on('login_expired', (reason) => expired.push(reason));
  const device = deviceAdapter({ timers, log: core.wrapLog((...a) => logs.push(a.join(' '))) });
  const controller = new WpuController({
    adapter: device.adapter,
    client: core.client,
    problems: core.problems,
    isLoginExpired: () => core.loginExpired,
    requestMetrics: () => core.refreshMetrics(),
    now: timers.now,
  });
  const logins = () => logs.filter((l) => /^Logging in again with the stored/.test(l)).length;
  return {
    timers, world, net, logs, store, core, expired, device, controller, logins,
  };
}

async function addHeatPump(s) {
  await s.controller.init();
  s.core.attach(DEVICE_ID, s.controller);
}

async function pairedAndRunning(s) {
  await s.core.start();
  await s.core.login(s.world.credentials());
  await addHeatPump(s);
  await s.timers.runFor(10 * MIN);
  assert.equal(s.device.status.available, true);
  assert.equal(s.device.caps.get('itho_mode'), 'standby');
  assert.equal(typeof s.device.caps.get('alarm_generic'), 'boolean');
}

for (const [name, outage, hours, maxLogins] of [
  ['Itho down (HTTP 503 everywhere) for 6 hours', '5xx', 6, 5],
  ['the network gone for 2 hours', 'network', 2, 3],
]) {
  test(`${name}: unavailable during, a data problem after an hour, recovered after, no login storm`, async () => {
    const s = scenario();
    await pairedAndRunning(s);
    const metricsBefore = s.world.metricsCalls;
    const fired = [];
    s.core.on('data_problem', (what) => fired.push(what));
    s.net.outage = outage;
    await s.timers.runFor(hours * HOUR);
    assert.equal(s.device.status.available, false);
    assert.equal(fired[0], 'Live values: no new values from Itho for over an hour');
    const loginsDuring = s.logins();
    process.stdout.write(`# ${name}: ${loginsDuring} login attempt(s)\n`);
    // the session (60 min) runs out during the outage; logins back off from 15 minutes, doubling up to 4 hours
    assert.ok(loginsDuring <= maxLogins, `${loginsDuring} login attempts in ${hours} h`);
    s.net.outage = null;
    await s.timers.runFor(45 * MIN);
    assert.equal(s.device.status.available, true, s.logs.slice(-5).join('\n'));
    assert.ok(s.world.metricsCalls > metricsBefore);
    assert.equal(s.core.loginExpired, false);
    assert.deepEqual(s.expired, []);
    assert.equal(s.logins(), loginsDuring, 'no login after the recovery: the refresh token still works');
    assert.deepEqual(s.device.triggers.filter((t) => t.card === 'fault_logged'), []);
    // an outage is not a change at Itho: no warning says so; the problems end with new values and the next fault check
    assert.doesNotMatch(String(s.device.status.warning), /warnings\.changed/);
    await s.timers.runFor(HOUR);
    assert.deepEqual(s.core.problems.list(), []);
    // each fired once; a fault log not checked for 6 hours is a problem too, noticed by the first poll after 6 hours
    assert.deepEqual(fired, ['Live values: no new values from Itho for over an hour', ...(hours >= 6 ? ['Fault log: the fault log was not checked for 6 hours'] : [])]);
    s.controller.stop();
    s.core.stop();
  });
}

test('config.php unreachable at app start with no cached copy: waits, then recovers by itself', async () => {
  const s = scenario({
    settings: (world) => ({
      // a restart after a version whose cached config was discarded: login kept, no config
      session: {
        state: world.state, refreshToken: world.refreshToken, appId: APP_ID, expiresAt: Date.parse('2026-12-14T09:50:00Z'), obtainedAt: Date.parse('2026-12-14T08:50:00Z'),
      },
      credentials: world.credentials(),
    }),
  });
  s.net.outage = 'config';
  await s.core.start();
  assert.ok(s.logs.some((l) => /^Portal configuration not refreshed/.test(l)));
  await addHeatPump(s);
  await s.timers.runFor(2 * HOUR);
  assert.equal(s.device.status.available, false);
  assert.equal(s.logins(), 0, 'no login without a configuration');
  assert.equal(s.store.get('config'), null);
  s.net.outage = null;
  await s.timers.runFor(45 * MIN);
  assert.ok(s.store.get('config'));
  assert.equal(s.device.status.available, true, s.logs.slice(-5).join('\n'));
  assert.deepEqual(s.expired, []);
  s.controller.stop();
  s.core.stop();
});

test('a Homey restart in the middle of the kWh backfill resumes where it was, without asking a year twice', async () => {
  const requests = [];
  const client = {
    async report(id, { start, logTypeId }) {
      requests.push({ start, logTypeId });
      const year = new Date(start + 200 * 24 * HOUR).getUTCFullYear();
      if (year < 2024) return [reportOf(124, [])];
      return [124, 125, 126, 123].map((c) => reportOf(c, [[`${year}-06-01`, c + year]]));
    },
  };
  const store = new Map();
  const now = () => Date.parse('2026-12-14T09:00:00Z');
  const start = (log) => {
    const device = deviceAdapter({ timers: manualTimers(), log, store });
    return new WpuController({ adapter: device.adapter, client, now });
  };
  const first = start(() => {});
  await first.pollHistory();
  await first.pollHistory();
  first.stop();
  const asked = requests.map((r) => r.start);
  // restart: a new controller on the same store
  const second = start(() => {});
  const kwhHistory = () => (store.get('kwhHistory') || {}).value;
  const done = () => Boolean(kwhHistory() && kwhHistory().backfill.done);
  for (let i = 0; i < 5 && !done(); i += 1) await second.pollHistory();
  // each backfill year once (an Avg retry of a year is the same window with logTypeId 2)
  const keys = requests.map((r) => `${r.start}/${r.logTypeId}`);
  assert.equal(new Set(keys).size, keys.length, 'a year was asked twice');
  const starts = requests.map((r) => r.start);
  assert.ok(starts.slice(asked.length).every((s) => s < Math.min(...asked)), 'the restart went on with older years');
  const history = kwhHistory();
  assert.equal(history.backfill.done, true);
  assert.deepEqual(Object.keys(history.days).sort(), ['2024-06-01', '2025-06-01', '2026-06-01']);
});

test('the DST nights (29 Mar and 25 Oct 2026): hot-water window, today\'s kWh and fault dates follow local time', () => {
  const at = (month, day, hour, minute = 0) => zonedTimeToUtc({
    year: 2026, month, day, hour, minute,
  }, TZ);
  const check = (nowMs, lastFiredDay) => checkHotWaterLow({
    nowMs, timeZone: TZ, tankTop: 38, threshold: 40, windowStart: 2, windowEnd: 4, lastFiredDay,
  });
  // spring forward: 02:00 does not exist; 01:59 CET is outside the window, 03:00 CEST inside
  assert.equal(Date.parse('2026-03-29T00:59:00Z'), at(3, 29, 1, 59));
  assert.equal(check(Date.parse('2026-03-29T00:59:00Z')).fire, false);
  assert.deepEqual(check(Date.parse('2026-03-29T01:00:00Z')), { fire: true, day: '2026-03-29' });
  // fall back: 02:30 happens twice; the second one does not fire again
  const first = check(Date.parse('2026-10-25T00:30:00Z'));
  assert.deepEqual(first, { fire: true, day: '2026-10-25' });
  assert.equal(check(Date.parse('2026-10-25T01:30:00Z'), first.day).fire, false);

  // today's kWh: the baseline is taken after local midnight, and "today" ends at local midnight, on both nights
  for (const [month, day] of [[3, 29], [10, 25]]) {
    const midnight = at(month, day, 0);
    const label = `2026-${String(month).padStart(2, '0')}-${day}`;
    const baseline = updateDayBaseline(null, {
      nowMs: midnight + 5 * MIN, timeZone: TZ, counters: [100, 50, 0, 10], dataAtMs: midnight + 2 * MIN,
    });
    assert.equal(baseline.day, label);
    const lateEvening = at(month, day, 23, 30);
    const today = kwhToday(baseline, [112, 53, 0, 10.4], lateEvening, TZ);
    assert.deepEqual(today, {
      day: label, since: midnight + 2 * MIN, fromMidnight: true, values: [12, 3, 0, 0.4],
    });
    assert.equal(kwhToday(baseline, [112, 53, 0, 10.4], at(month, day + 1, 0, 1), TZ), null);
  }

  // fault days: Itho stamps local midnight in UTC; the offset changes between the two days
  const faults = parseFaults([
    { description: '20 - CV waterdruk laag', timeStamps: ['2026-03-28T23:00:00Z', '2026-03-29T22:00:00Z'] },
    { description: '36 - OpenTherm communicatie fout', timeStamps: ['2026-10-24T22:00:00Z', '2026-10-25T23:00:00Z'] },
  ], TZ);
  assert.deepEqual(faults.map((f) => f.days), [['2026-03-29', '2026-03-30'], ['2026-10-25', '2026-10-26']]);
  assert.equal(hasRecentFault(faults, '2026-10-27'), true);
  assert.equal(hasRecentFault(faults, '2026-10-28'), false);
});

test('after a night without a router the values are back within half an hour, also when Itho wants a full login', async () => {
  for (const hours of [2, 4, 9]) {
    const s = scenario();
    await pairedAndRunning(s);
    s.net.outage = 'network';
    await s.timers.runFor(hours * HOUR);
    assert.equal(s.device.status.available, false);
    s.world.renewMode = 'reject';
    s.net.outage = null;
    await s.timers.runFor(35 * MIN);
    assert.equal(s.device.status.available, true, `after ${hours} hours`);
    s.controller.stop();
    s.core.stop();
  }
});
