'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  nextHistoryRequest, applyHistoryResponse, emptyHistory, kwhPointsFromReport, YEAR_MINUTES, utcDayStart,
} = require('../lib/history');
const {
  aggregateEnergy, energySteps, buildSamples, updateDayBaseline, kwhToday,
} = require('../lib/energy');
const { trackHotWaterRun } = require('../lib/hotwater');
const { decodeReport } = require('../lib/report');
const { widgetPayload } = require('../lib/widgets');
const { zonedTimeToUtc } = require('../lib/time');
const { DEVICE_ID, TZ, fixture } = require('./helpers');

const DAY = 24 * 60 * 60 * 1000;

/** A report answer as Itho encodes it: base64 LE float32 values and uint32 unix seconds. */
function reportSeries(category, points) {
  const data = Buffer.alloc(points.length * 4);
  const ts = Buffer.alloc(points.length * 4);
  points.forEach(([label, value], i) => {
    data.writeFloatLE(value, i * 4);
    ts.writeUInt32LE(Date.parse(`${label}T00:00:00Z`) / 1000, i * 4);
  });
  return {
    dataCategory: category, dataUnit: 11, data: data.toString('base64'), timeStamps: ts.toString('base64'),
  };
}

/** Days from `from` to `to` (inclusive) with counters growing by `perDay`. */
function days(from, to, start, perDay) {
  const out = {};
  let v = start.slice();
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY) {
    out[new Date(t).toISOString().slice(0, 10)] = v.slice();
    v = v.map((x, i) => (x === null ? null : x + perDay[i]));
  }
  return out;
}

const NOW = zonedTimeToUtc({
  year: 2026, month: 12, day: 14, hour: 12,
}, TZ);

test('backfill plan: one year per request walking back, then a daily refresh of the last 3 days', () => {
  const first = nextHistoryRequest(null, NOW);
  const tomorrow = utcDayStart('2026-12-15');
  assert.deepEqual(first, { kind: 'backfill', start: tomorrow - 365 * DAY, takeMinutes: YEAR_MINUTES });
  assert.equal(YEAR_MINUTES, 525600);

  const year1 = [reportSeries(124, [['2026-01-01', 100], ['2026-12-14', 400]])];
  let { history } = applyHistoryResponse(null, first, decodeReport(year1), NOW);
  assert.equal(history.backfill.done, false);
  const second = nextHistoryRequest(history, NOW);
  assert.deepEqual(second, { kind: 'backfill', start: first.start - 365 * DAY, takeMinutes: YEAR_MINUTES });

  // a year before installation: series exist but carry only zeros → backfill ends
  ({ history } = applyHistoryResponse(history, second, decodeReport([reportSeries(124, [['2025-06-01', 0]])]), NOW));
  assert.equal(history.backfill.done, true);
  assert.equal(history.backfill.windows, 2);
  assert.equal(history.refreshedOn, '2026-12-14');
  assert.equal(nextHistoryRequest(history, NOW), null);

  const tomorrowNoon = NOW + DAY;
  assert.deepEqual(nextHistoryRequest(history, tomorrowNoon), {
    kind: 'refresh', start: utcDayStart('2026-12-12'), takeMinutes: 4 * 24 * 60,
  });
});

test('refresh: done for the day only once today\'s point is in', () => {
  const h = {
    ...emptyHistory(), days: { '2026-12-12': [null, 49, null, null, null, null] }, backfill: { done: true, nextEnd: 0, windows: 3 }, refreshedOn: '2026-12-13',
  };
  const req = nextHistoryRequest(h, NOW);
  let { history } = applyHistoryResponse(h, req, decodeReport([reportSeries(125, [['2026-12-13', 50]])]), NOW);
  assert.equal(history.refreshedOn, '2026-12-13');
  assert.ok(nextHistoryRequest(history, NOW));
  ({ history } = applyHistoryResponse(history, req, decodeReport([reportSeries(125, [['2026-12-14', 51]])]), NOW));
  assert.equal(history.refreshedOn, '2026-12-14');
  assert.deepEqual(history.days['2026-12-14'], [null, 51, null, null, null, null]);
  assert.equal(nextHistoryRequest(history, NOW), null);
});

test('kWh points from the week fixture: [heating, hot water, cooling, standby, ground in, ground out] per UTC day', () => {
  const points = kwhPointsFromReport(decodeReport(fixture('report-week.json')));
  assert.deepEqual(points.get('2026-07-10'), [1000, 700, 200, 15, 7.8, 2.53]);
  assert.deepEqual(points.get('2026-07-16'), [1000, 708, 210, 15, 7.82, 2.71]);
  assert.equal(points.size, 7);
});

test('daily differences: the step that ends at point D is day D\'s energy', () => {
  const steps = energySteps(buildSamples({ '2026-12-01': [10, 20, 0, 5], '2026-12-02': [12, 21, 0, 5] }));
  assert.deepEqual(steps.map((s) => [s.day, s.category, s.kwh, s.gap]), [
    ['2026-12-02', 0, 2, false], ['2026-12-02', 1, 1, false], ['2026-12-02', 2, 0, false], ['2026-12-02', 3, 0, false],
  ]);
});

test('a gap across a month boundary lands in the month where it ends, marked', () => {
  const history = {
    ...days('2026-01-01', '2026-01-28', [1000, 500, 0, 10], [10, 5, 0, 0.5]),
    // 2026-01-29 .. 2026-02-03 missing; 2026-02-04 resumes with the energy of the gap included
    ...days('2026-02-04', '2026-02-28', [1000 + 27 * 10 + 7 * 10, 500 + 27 * 5 + 7 * 5, 0, 10 + 27 * 0.5 + 7 * 0.5], [10, 5, 0, 0.5]),
  };
  const now = zonedTimeToUtc({
    year: 2026, month: 2, day: 27, hour: 12,
  }, TZ);
  const r = aggregateEnergy({
    days: history, period: 'year', nowMs: now, timeZone: TZ,
  });
  const jan = r.buckets.find((b) => b.key === '2026-01');
  const feb = r.buckets.find((b) => b.key === '2026-02');
  // January: the 27 steps between Jan 1 and Jan 28 (days Jan 2..28)
  assert.deepEqual(jan.values, [270, 135, 0, 13.5]);
  assert.equal(jan.gap, false);
  // February: the gap step (Jan 28 → Feb 4: 7 days) plus Feb 5..28
  assert.deepEqual(feb.values, [70 + 240, 35 + 120, 0, 3.5 + 12]);
  assert.equal(feb.gap, true);
  assert.equal(feb.current, true);
  // a month without any data stays null, not zero
  assert.deepEqual(r.buckets.find((b) => b.key === '2025-12').values, [null, null, null, null]);
  assert.equal(r.buckets.length, 12);
  assert.equal(r.buckets[0].key, '2025-03');
});

test('a counter that stays flat gives zero, not a gap', () => {
  const history = days('2026-12-01', '2026-12-10', [1000, 700, 200, 15], [0, 1, 0, 0]);
  const r = aggregateEnergy({
    days: history, period: 'month', nowMs: NOW, timeZone: TZ,
  });
  const d5 = r.buckets.find((b) => b.key === '2026-12-05');
  assert.deepEqual(d5.values, [0, 1, 0, 0]);
  assert.equal(d5.gap, false);
  assert.deepEqual(r.totals, [0, 9, 0, 0]);
  assert.deepEqual(r.shares, [0, 100, 0, 0]);
  assert.equal(r.buckets.length, 31);
  assert.deepEqual(r.buckets.find((b) => b.key === '2026-12-20').values, [null, null, null, null]);
});

test('a missing category (no cooling series) stays null; the others aggregate', () => {
  const history = days('2026-10-01', '2026-12-13', [500, 300, null, 20], [3, 2, null, 0.25]);
  const r = aggregateEnergy({
    days: history, period: 'year', nowMs: NOW, timeZone: TZ,
  });
  const nov = r.buckets.find((b) => b.key === '2026-11');
  assert.equal(nov.values[2], null);
  assert.deepEqual(nov.values, [90, 60, null, 7.5]);
  assert.equal(r.totals[2], 0);
  assert.equal(r.shares.length, 4);
  assert.equal(r.shares[2], 0);
});

test('live counters replace today\'s partial point; a counter reset counts from zero', () => {
  const history = days('2026-12-12', '2026-12-14', [96, 48, 0, 5], [4, 2, 0, 0]);
  const live = { atMs: NOW, values: [106, 53, 0, 5] }; // today 14 Dec so far: live minus the end of 13 Dec (100, 50)
  const r = aggregateEnergy({
    days: history, live, period: 'month', nowMs: NOW, timeZone: TZ,
  });
  assert.deepEqual(r.buckets.find((b) => b.key === '2026-12-14').values, [6, 3, 0, 0]);
  assert.equal(r.buckets.find((b) => b.key === '2026-12-14').current, true);

  const reset = energySteps(buildSamples({ '2026-12-01': [2000, 0, 0, 0], '2026-12-02': [3, 0, 0, 0] }));
  assert.equal(reset[0].kwh, 3);
  assert.equal(reset[0].reset, true);
  const blip = energySteps(buildSamples({ '2026-12-01': [2000, 0, 0, 0], '2026-12-02': [1999, 0, 0, 0] }));
  assert.equal(blip[0].kwh, 0);
});

test('all years by year, from the first data year', () => {
  const history = {
    ...days('2024-12-30', '2025-01-02', [10, 10, 10, 10], [1, 1, 1, 1]),
    ...days('2026-12-10', '2026-12-11', [800, 800, 800, 800], [1, 1, 1, 1]),
  };
  const r = aggregateEnergy({
    days: history, period: 'all', nowMs: NOW, timeZone: TZ,
  });
  assert.deepEqual(r.buckets.map((b) => b.key), ['2024', '2025', '2026']);
  // 2024 holds one step (ending 12-31), 2025 two (ending 01-01 and 01-02)
  assert.deepEqual(r.buckets[0].values, [1, 1, 1, 1]);
  assert.deepEqual(r.buckets[1].values, [2, 2, 2, 2]);
  // the step 2025-01-02 → 2026-12-10 is a gap that ends in 2026
  assert.equal(r.buckets[2].gap, true);
  assert.equal(r.buckets[1].gap, false);
});

test('kWh today: counters now minus the counters at the first poll of the local day', () => {
  const morning = zonedTimeToUtc({
    year: 2026, month: 12, day: 14, hour: 0, minute: 4,
  }, TZ);
  let b = updateDayBaseline(null, { nowMs: morning, timeZone: TZ, counters: [1198, 799, 300, null] });
  assert.deepEqual(b, { day: '2026-12-14', at: morning, values: [1198, 799, 300, null] });
  // same day: unchanged object; a category that was missing is filled in
  assert.equal(updateDayBaseline(b, { nowMs: NOW, timeZone: TZ, counters: [1200, 800, 300, null] }), b);
  b = updateDayBaseline(b, { nowMs: NOW, timeZone: TZ, counters: [1200, 800, 300, 20] });
  assert.deepEqual(b.values, [1198, 799, 300, 20]);
  const t = kwhToday(b, [1200, 802, 300, 20], NOW, TZ);
  assert.deepEqual(t.values, [2, 3, 0, 0]);
  assert.equal(t.fromMidnight, true);
  // a new local day starts a new baseline; 23:30Z is already the next day in Brussels
  const lateUtc = Date.parse('2026-12-14T23:30:00Z');
  assert.equal(kwhToday(b, [1200, 802, 300, 20], lateUtc, TZ), null);
  const nb = updateDayBaseline(b, { nowMs: lateUtc, timeZone: TZ, counters: [1201, 803, 300, 20] });
  assert.equal(nb.day, '2026-12-15');
  // a baseline taken at noon is marked as not from midnight
  const noon = updateDayBaseline(null, { nowMs: NOW, timeZone: TZ, counters: [1, 1, 1, 1] });
  assert.equal(kwhToday(noon, [1, 2, 1, 1], NOW, TZ).fromMidnight, false);
});

test('hot-water runs: start, still running, end', () => {
  let s = trackHotWaterRun(null, { mode: 'heating', atMs: 1 });
  assert.equal(s.running, false);
  s = trackHotWaterRun(s, { mode: 'hot_water', atMs: 100 });
  s = trackHotWaterRun(s, { mode: 'hot_water', atMs: 200 });
  assert.deepEqual(s, {
    running: true, startedAt: 100, endedAt: null,
  });
  s = trackHotWaterRun(s, { mode: 'standby', atMs: 300 });
  assert.deepEqual(s, {
    running: false, startedAt: 100, endedAt: 300,
  });
});

test('widget payloads from a snapshot', () => {
  const snap = {
    name: 'Heat pump',
    values: {
      itho_mode: 'hot_water',
      itho_compressor: true,
      'measure_temperature.tank_top': 48.5,
      'measure_temperature.tank_bottom': 41,
      'measure_temperature.room': 21.2,
      itho_setpoint: 21,
      'measure_temperature.outdoor': 3.4,
      itho_hot_water_litres: 180,
      'meter_power.heating': 106,
      'meter_power.hot_water': 53,
      'meter_power.cooling': 0,
      'meter_power.standby': 5,
    },
    settings: { hw_low_threshold: 40 },
    dataAt: NOW - 6 * 60 * 1000,
    kwhHistory: { ...emptyHistory(), days: days('2026-12-12', '2026-12-14', [96, 48, 0, 5], [4, 2, 0, 0]) },
    kwhBaseline: { day: '2026-12-14', at: NOW - 11 * 3600e3, values: [104, 52, 0, 5] },
    hwRun: { running: true, startedAt: NOW - 20 * 60e3, endedAt: null },
    timeZone: TZ,
  };
  const status = widgetPayload('status', snap);
  assert.equal(status.mode, 'hot_water');
  assert.equal(status.compressor, true);
  assert.equal(status.tankTop, 48.5);
  assert.equal(status.room, 21.2);
  assert.equal(status.dataAt, NOW - 6 * 60 * 1000);
  const hw = widgetPayload('hotwater', snap, { nowMs: NOW });
  assert.equal(hw.threshold, 40);
  assert.equal(hw.kwhToday.value, 1);
  assert.equal(hw.litres, 180);
  assert.equal(hw.run.running, true);
  const energy = widgetPayload('energy', snap, { period: 'month', nowMs: NOW });
  assert.equal(energy.period, 'month');
  assert.deepEqual(energy.buckets.find((b) => b.key === '2026-12-14').values, [6, 3, 0, 0]);
  const old = widgetPayload('energy', { ...snap, dataAt: NOW - 24 * 3600e3 }, { period: 'month', nowMs: NOW });
  assert.notDeepEqual((old.buckets.find((b) => b.key === '2026-12-14') || {}).values, [6, 3, 0, 0], 'counters of yesterday are not today\'s energy');
  assert.equal(energy.history.days, 3);
  assert.throws(() => widgetPayload('nope', snap));
});

test('the week fixture books a day\'s kWh on that day (point D = counter at the end of day D)', () => {
  const decoded = decodeReport(fixture('report-week.json'));
  const steps = energySteps(buildSamples(Object.fromEntries(kwhPointsFromReport(decoded))));
  const hotWater = Object.fromEntries(steps.filter((s) => s.category === 1).map((s) => [s.day, s.kwh]));
  // The hot-water mode hours (category 426) rose during 07-13 and not during 07-14 ...
  const hours = decoded.find((s) => s.category === 426).points;
  const firstOf = (label) => Math.round(hours.find((p) => new Date(p.t).toISOString().startsWith(label)).v);
  assert.equal(firstOf('2026-07-14') - firstOf('2026-07-13'), 1);
  assert.equal(firstOf('2026-07-15') - firstOf('2026-07-14'), 0);
  // ... so 07-13 used hot-water energy and 07-14 did not: the points for 07-13 and 07-14 are both 705.
  assert.equal(hotWater['2026-07-13'], 2);
  assert.equal(hotWater['2026-07-14'], 0);
});

test('the day fixture\'s 12-14 point is today so far; the live counters replace it', () => {
  const points = kwhPointsFromReport(decodeReport(fixture('report-day.json')));
  const { metrics } = fixture('latestmetrics.json').results[DEVICE_ID];
  const value = (name) => metrics.find((m) => m.name === name).value;
  const live = {
    atMs: Math.max(...metrics.filter((m) => /^kWh(CH|DHW|Cooling|Standby)$/.test(m.name)).map((m) => m.timeStamp)),
    values: [value('kWhCH'), value('kWhDHW'), value('kWhCooling'), value('kWhStandby')],
  };
  // The compressor and a hot-water run were still going that morning, yet the point equals the live counters.
  assert.deepEqual(points.get('2026-12-14').slice(0, 4), live.values);
  const month = (l) => aggregateEnergy({
    days: Object.fromEntries(points), live: l, period: 'month', nowMs: l.atMs, timeZone: TZ,
  }).buckets;
  assert.deepEqual(month(live).find((b) => b.key === '2026-12-14').values, [4, 1, 0, 0]);
  assert.deepEqual(month(live).find((b) => b.key === '2026-12-13').values, [null, null, null, null]);
  const later = { atMs: live.atMs + 2 * 3600e3, values: [1203, 801, 300, 20] };
  assert.deepEqual(month(later).find((b) => b.key === '2026-12-14').values, [7, 2, 0, 0]);
});

test('the refresh after a long downtime starts at the last stored day', () => {
  const h = emptyHistory();
  h.backfill.done = true;
  h.days = { '2026-11-30': [1, 1, 1, 1] };
  h.refreshedOn = '2026-11-30';
  const req = nextHistoryRequest(h, NOW);
  assert.equal(req.kind, 'refresh');
  assert.equal(req.start, utcDayStart('2026-11-30'));
  assert.equal(req.takeMinutes, 15 * 24 * 60);
  // never more than a year
  h.days = { '2024-01-01': [1, 1, 1, 1] };
  assert.equal(nextHistoryRequest(h, NOW).takeMinutes, YEAR_MINUTES);
});

test('a new day\'s kWh baseline waits for data stamped after local midnight', () => {
  const at = (day, hour, minute) => zonedTimeToUtc({
    year: 2026, month: 12, day, hour, minute,
  }, TZ);
  const yesterday = { day: '2026-12-13', at: at(13, 0, 4), values: [1188, 794, 300, 20] };
  const counters = [1196, 799, 300, 20];
  assert.equal(updateDayBaseline(yesterday, {
    nowMs: at(14, 0, 5), timeZone: TZ, counters, dataAtMs: at(13, 23, 58),
  }), yesterday);
  assert.deepEqual(updateDayBaseline(yesterday, {
    nowMs: at(14, 0, 9), timeZone: TZ, counters, dataAtMs: at(14, 0, 2),
  }), { day: '2026-12-14', at: at(14, 0, 2), values: counters });
});

test('the month view counts in UTC days, like the history: the first hours of a month show the last day of the month before', () => {
  const nowMs = Date.parse('2026-11-30T23:30:00Z'); // 1 December, 00:30 in Brussels
  const energy = aggregateEnergy({
    days: { '2026-11-28': [100, 50, 0, 10], '2026-11-29': [110, 55, 0, 11] },
    live: { atMs: nowMs, values: [118, 57, 0, 12] },
    period: 'month',
    nowMs,
    timeZone: TZ,
  });
  assert.equal(energy.today, '2026-11-30');
  assert.deepEqual(energy.buckets.find((b) => b.key === '2026-11-30').values, [8, 2, 0, 1]);
});

test('only a counter that fell below half was restarted; a stale live value a little lower was not', () => {
  const steps = (to) => energySteps([
    { label: '2026-12-13', at: 1, values: [100, 50, 0, 5] }, { label: '2026-12-14', at: 2, values: [to, 50, 0, 5] },
  ]).filter(({ category }) => category === 0).map(({ kwh, reset }) => [kwh, reset]);
  assert.deepEqual([steps(97), steps(4)], [[[0, false]], [[4, true]]]);
});
