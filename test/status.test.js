'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AppCore } = require('../lib/core');
const { EventLog, EVENTS_MAX, EVENTS_MAX_BYTES } = require('../lib/events');
const { httpsTransport } = require('../lib/http');
const { maskEmail, statusReport } = require('../lib/status');
const { WpuController } = require('../lib/wpu');
const {
  DEVICE_ID, TZ, clockTimers, deviceAdapter, fakeHttps, harness, ithoWorld, manualTimers, memoryStore,
} = require('./helpers');

const NO_APP = Object.freeze({
  account: null, login: 'ok', expiresAt: null, nextRenewalAt: null, nextLoginAt: null, problems: [], events: [],
});
const reportFor = (heatPumps, nowMs, extra = {}) => statusReport({
  app: { ...NO_APP, ...(extra.app || {}) }, heatPumps, nowMs, timeZone: TZ, language: 'en', version: '1.0.0', ...extra,
});

test('the e-mail address is masked as a***@d***.tld', () => {
  assert.equal(maskEmail('resident.person@mailbox.test'), 'r***@m***.test');
  assert.equal(maskEmail('a@domain.co.uk'), 'a***@d***.uk');
  assert.equal(maskEmail('nodomain'), '***');
  assert.equal(maskEmail(''), '***');
});

test('the event list keeps the last 50 lines under ~20 KB, in memory, redacted', () => {
  let clock = 1_000_000;
  const events = new EventLog({ now: () => clock, redact: (t) => t.replaceAll('secret-pw', '[redacted]') });
  events.add('first with secret-pw');
  assert.equal(events.list()[0].text, 'first with [redacted]');
  for (let i = 0; i < 80; i += 1) {
    clock += 1000;
    events.add(`line ${i}`);
  }
  assert.equal(events.list().length, EVENTS_MAX);
  assert.equal(events.list()[0].text, 'line 79');
  assert.ok(!JSON.stringify(events.list()).includes('secret-pw'));
  for (let i = 0; i < 60; i += 1) events.add('x'.repeat(1000));
  assert.ok(Buffer.byteLength(JSON.stringify(events.items)) <= EVENTS_MAX_BYTES);
});

test('the status report: login, next renewal, heat pumps and events in local time, and no secret anywhere', async () => {
  const clock = Date.parse('2026-12-14T10:00:00Z');
  const world = ithoWorld({ now: () => clock });
  const store = memoryStore();
  const core = new AppCore({
    settings: store, transport: world.transport, timers: manualTimers(), now: () => clock,
  });
  await core.start();
  await core.login(world.credentials());
  core.attach('x', { onMetrics: async () => {}, onMetricsError: async () => {} });
  const report = statusReport({
    app: core.status(),
    heatPumps: [{
      name: 'Heat pump', available: true, dataAt: clock - 7 * 60 * 1000, historyDays: 731, backfillDone: true, counterSource: 'counters from logTypeId=3 (Max)',
    }],
    nowMs: clock,
    timeZone: TZ,
    language: 'en',
    version: '0.9.0',
    redact: (text) => core.redact(text),
  });
  assert.equal(report.account, 'r***@m***.test');
  assert.equal(report.login, 'ok');
  assert.equal(report.generatedAt, '14 Dec 2026, 11:00');
  // 10 minutes before the session's expiry (60 minutes after the login)
  assert.equal(report.nextRenewalAt, '14 Dec 2026, 11:50');
  assert.equal(report.heatPumps[0].dataAgeMinutes, 7);
  assert.ok(report.events.some((e) => /^Logged in: 1 heat pump/.test(e.text)), JSON.stringify(report.events));
  assert.match(report.text, /^Itho Daalderop WPU 0\.9\.0, status at 14 Dec 2026, 11:00 \(Europe\/Brussels\)\n/);
  assert.match(report.text, /Heat pump 1: available; data 7 min old; history 731 day\(s\), backfill done; counters from logTypeId=3 \(Max\)/);
  assert.ok(!report.text.includes('Heat pump\n') && !/name/.test(report.text));
  assert.equal(store.get('events'), null, 'the events stay in memory');
  const out = JSON.stringify(report);
  for (const secret of world.secrets) assert.ok(!out.includes(secret), 'a secret reached the status page');
  core.stop();
});

test('the status page and its diagnostics show no live fault flags', async () => {
  const h = harness();
  await h.controller.pollFaults();
  await h.poll(); // the saved answer has FaultFlags_1 = 16
  const report = reportFor([{ name: 'Heat pump', available: true, ...h.controller.status() }], h.now());
  assert.equal('liveFaults' in report.heatPumps[0], false);
  assert.doesNotMatch(report.text, /live fault/i);
});

test('which report type served the counters is in the diagnostics text, not on the status page', () => {
  const report = reportFor([{
    name: 'Heat pump', available: true, historyDays: 2, backfillDone: true, counterSource: 'counters from logTypeId=3 (Max)',
  }], Date.parse('2026-12-14T10:00:00Z'));
  assert.equal('counterSource' in report.heatPumps[0], false);
  assert.match(report.text, /counters from logTypeId=3 \(Max\)/);
});

test('the diagnostics text carries Itho\'s own timestamp of each value; old values are still shown', async () => {
  const h = harness();
  await h.poll(); // the saved answer: most values from 11:49, hot water litres from two days before
  const report = reportFor([{ name: 'Heat pump', available: true, ...h.controller.status() }], h.now());
  assert.equal('valueTimes' in report.heatPumps[0], false, 'not on the status page');
  assert.match(report.text, /\n {2}Itho timestamps: 14 Dec 2026, 11:59 for kWhStandby; 14 Dec 2026, 11:51 for T_Source_S, T_Source_R, /);
  assert.match(report.text, /; 14 Dec 2026, 11:49 for 16 values; 12 Dec 2026, 01:00 for Domestic_Hot_Water_Consumed\n/);
  assert.equal(typeof h.caps.get('itho_hot_water_litres'), 'number', 'an old value is not rejected by its age');
});

test('no heat pump id reaches the events, the status page or the diagnostics, also when its requests fail', async () => {
  const timers = clockTimers(Date.parse('2026-12-14T09:00:00Z'));
  const world = ithoWorld({ now: timers.now, freshMetrics: true });
  const failing = httpsTransport({
    request: fakeHttps(({ req }) => req.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).request,
  });
  const transport = (req) => (/\/(errornotifications|report)\//.test(req.url) ? failing(req) : world.transport(req));
  const logs = [];
  const core = new AppCore({
    settings: memoryStore(), transport, log: (line) => logs.push(line), timers, now: timers.now,
  });
  const device = deviceAdapter({ timers, log: core.wrapLog((...a) => logs.push(a.join(' '))) });
  const controller = new WpuController({
    adapter: device.adapter, client: core.client, problems: core.problems, isLoginExpired: () => core.loginExpired, now: timers.now,
  });
  await core.start();
  await core.login(world.credentials());
  await controller.init();
  core.attach(DEVICE_ID, controller);
  await timers.runFor(3 * 60 * 60 * 1000);
  assert.ok(logs.some((l) => l.includes('/devices/{id}/errornotifications/: ECONNRESET')), logs.join('\n'));
  const report = statusReport({
    app: core.status(),
    heatPumps: [{ name: 'Heat pump', available: true, ...controller.status() }],
    nowMs: timers.now(),
    timeZone: TZ,
    language: 'en',
    version: '1.0.0',
    redact: (text) => core.redact(text),
  });
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  for (const [where, text] of [['events', JSON.stringify(core.status().events)], ['status page', JSON.stringify(report)], ['diagnostics', report.text]]) {
    assert.doesNotMatch(text, UUID, where);
  }
  core.stop();
  controller.stop();
});
