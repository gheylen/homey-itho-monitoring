'use strict';

/*
 * The efficiency estimate and the ground loop. Measured values come from saved
 * live answers (test/fixtures) and from the 2025 monthly counter steps.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { efficiency, groundHeatReturned, scop12 } = require('../lib/efficiency');
const { TEMPERATURE_SENSORS } = require('../lib/flow');
const { emptyHistory, kwhPointsFromReport } = require('../lib/history');
const { readMetrics } = require('../lib/metrics');
const { decodeReport } = require('../lib/report');
const { statusReport } = require('../lib/status');
const { zonedTimeToUtc } = require('../lib/time');
const { widgetPayload } = require('../lib/widgets');
const {
  DEVICE_ID, TZ, fixture, harness, metricsJson, reportOf,
} = require('./helpers');

const ROOT = path.join(__dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

function metricsOf(pairs) {
  return new Map(Object.entries(pairs).map(([name, value]) => [name, { value, timeStamp: 0 }]));
}

const at = (year, month, day, hour = 12) => zonedTimeToUtc({
  year, month, day, hour,
}, TZ);
const cards = (h, ...ids) => h.triggers.filter((x) => ids.includes(x.card));

/*
 * Illustrative counters at the end of some days of a year: [heating kWh,
 * hot water kWh, cooling kWh, standby kWh, 439 MWh, 440 MWh]. The year:
 * 700 + 500 kWh of electricity and 3.86 MWh from the ground; January 250 kWh
 * and 1.00 MWh; July hot water only, 40 kWh and 0.09 MWh, with 0.80 MWh put
 * into the ground by cooling.
 */
const YEAR = Object.freeze({
  '2024-12-31': [1000, 900, 300, 20, 10.00, 5.00],
  '2025-01-31': [1200, 950, 300, 22, 11.00, 5.00],
  '2025-06-30': [1600, 1250, 310, 30, 13.50, 5.00],
  '2025-07-31': [1600, 1290, 380, 32, 13.59, 5.80],
  '2025-12-31': [1700, 1400, 390, 40, 13.86, 5.80],
});
const CATEGORIES = [124, 125, 126, 123, 439, 440];
const reportFrom = (days) => CATEGORIES.map((category, i) => reportOf(category, Object.keys(days).sort().map((label) => [label, days[label][i]])));

test('ground loop in and out come from T_Source_S and T_Source_R; 0 (absent) and values outside -10..40 °C are ignored', () => {
  assert.deepEqual(readMetrics(metricsOf({ T_Source_S: 18.5, T_Source_R: -2.5 })).values, {
    'measure_temperature.source_in': 18.5, 'measure_temperature.source_out': -2.5,
  });
  for (const value of [0, -10.5, 41]) {
    const r = readMetrics(metricsOf({ T_Source_S: value, T_Source_R: value }));
    assert.equal(r.values['measure_temperature.source_in'], undefined, String(value));
    assert.deepEqual(r.invalid.filter((n) => n.startsWith('T_Source')).sort(), ['T_Source_R', 'T_Source_S'], String(value));
  }
  const titles = readJson('drivers/wpu/driver.compose.json').capabilitiesOptions;
  assert.equal(titles['measure_temperature.source_in'].title.en, 'Ground loop in');
  assert.equal(titles['measure_temperature.source_out'].title.en, 'Ground loop out');
});

test('the temperature cards offer the ground loop, and its changes fire temperature_changed', async () => {
  assert.equal(TEMPERATURE_SENSORS.source_in, 'measure_temperature.source_in');
  assert.equal(TEMPERATURE_SENSORS.source_out, 'measure_temperature.source_out');
  const h = harness();
  await h.poll();
  h.client.metrics = metricsJson({ T_Source_S: 20.5 });
  await h.poll();
  assert.deepEqual(cards(h, 'temperature_changed'), [
    { card: 'temperature_changed', tokens: { temperature: 20.5 }, state: { sensor: 'source_in' } },
  ]);
});

test('the history keeps categories 439 and 440, from Max with the same Avg fallback', async () => {
  // the saved day report's 14 December point equals the live MWhSourceSupply / MWhSourceReturn
  const points = kwhPointsFromReport(decodeReport(fixture('report-day.json')));
  const live = fixture('latestmetrics.json').results[DEVICE_ID].metrics;
  const value = (name) => live.find((m) => m.name === name).value;
  assert.deepEqual(points.get('2026-12-14').slice(4), [value('MWhSourceSupply'), value('MWhSourceReturn')]);

  const h = harness();
  const full = reportFrom({ '2026-12-13': [1196, 799, 300, 20, 8.49, 3.2], '2026-12-14': [1200, 800, 300, 20, 8.5, 3.2] });
  const types = [];
  h.client.report = async (id, opts) => {
    types.push(opts.logTypeId);
    return opts.logTypeId === 3 ? full.filter((s) => s.dataCategory !== 439) : full;
  };
  await h.controller.pollHistory();
  assert.deepEqual(types, [3, 2]);
  assert.deepEqual(h.store.get('kwhHistory').days['2026-12-14'], [1200, 800, 300, 20, 8.5, 3.2]);
  assert.ok(h.logs.some((l) => /^Warning: .*category 439 \(ground heat taken\).*logTypeId=2 \(Avg\)/.test(l)), h.logs.join('\n'));
});

test('a stored history without the current version stamp is not used: it is fetched again', async () => {
  const h = harness();
  // a value without lib/store.js's stamp, in another shape
  h.store.raw.set('kwhHistory', {
    v: 2, days: { '2026-12-13': [1196, 799, 300, 20] }, backfill: { done: true, nextEnd: null, windows: 4 }, refreshedOn: '2026-12-14',
  });
  const requests = [];
  h.client.report = async (id, opts) => {
    requests.push(opts);
    return reportFrom({ '2026-12-14': [1200, 800, 300, 20, 8.5, 3.2] });
  };
  await h.controller.init();
  assert.equal(h.store.get('kwhHistory'), null);
  await h.controller.pollHistory();
  assert.equal(requests[0].takeMinutes, 525600, 'a backfill year, not the daily refresh');
  const history = h.store.get('kwhHistory');
  assert.deepEqual(history.days['2026-12-14'], [1200, 800, 300, 20, 8.5, 3.2]);
  h.controller.stop();
});

test('efficiency over a year 4.22, a winter month 5.0 and a summer month with hot water only 3.25', () => {
  assert.deepEqual(efficiency(YEAR, '2024-12-31', '2025-12-31'), {
    value: 4.2, exact: 4.22, days: 365, groundKwh: 3860, electricKwh: 1200,
  });
  assert.deepEqual(efficiency(YEAR, '2024-12-31', '2025-01-31'), {
    value: 5, exact: 5, days: 31, groundKwh: 1000, electricKwh: 250,
  });
  assert.deepEqual(efficiency(YEAR, '2025-06-30', '2025-07-31'), {
    value: 3.2, exact: 3.25, days: 31, groundKwh: 90, electricKwh: 40,
  });
  assert.equal(groundHeatReturned(YEAR, '2025-06-30', '2025-07-31'), 800);
  assert.equal(groundHeatReturned(YEAR, '2024-12-31', '2025-01-31'), null);
});

test('the efficiency hides under 30 days, with a missing counter, across a counter reset, and without electricity', () => {
  const day = (h, hw, g) => [h, hw, 0, 0, g, 0];
  assert.equal(efficiency({ '2025-07-01': day(0, 0, 1), '2025-07-30': day(0, 30, 1.06) }, '2025-07-01', '2025-07-31'), null);
  assert.equal(efficiency({ '2025-07-01': day(0, 0, 1), '2025-07-31': day(0, 30, 1.06) }, '2025-07-01', '2025-07-31').value, 3);
  assert.equal(efficiency(YEAR, '2025-07-01', '2025-07-31'), null, 'one point in the period');
  const noGround = Object.fromEntries(Object.entries(YEAR).map(([label, v]) => [label, [...v.slice(0, 4), null, null]]));
  assert.equal(efficiency(noGround, '2024-12-31', '2025-12-31'), null);
  assert.equal(efficiency({ ...YEAR, '2025-03-31': [10, 1000, 300, 25, 12, 5] }, '2024-12-31', '2025-12-31'), null);
  assert.equal(efficiency({ '2025-07-01': day(5, 5, 1), '2025-08-15': day(5, 5, 1.2) }, '2025-07-01', '2025-08-15'), null);
});

test('itho_efficiency is the efficiency of the last 365 days, and stays empty while the history spans less than 30 days', async () => {
  assert.equal(scop12(YEAR).value, 4.2);
  assert.equal(scop12({}), null);
  const h = harness({ now: at(2025, 12, 31) });
  const answers = [
    reportFrom({ '2025-12-11': [1690, 1390, 390, 39, 13.80, 5.80], '2025-12-31': YEAR['2025-12-31'] }),
    reportFrom(YEAR),
  ];
  h.client.report = async () => answers.shift();
  await h.controller.pollHistory();
  assert.equal(h.caps.get('itho_efficiency'), null);
  await h.controller.pollHistory();
  assert.equal(h.caps.get('itho_efficiency'), 4.2);
});

test('the energy widget shows the period\'s efficiency and the heat put into the ground by cooling', () => {
  const snap = {
    values: {}, settings: {}, dataAt: null, kwhHistory: { ...emptyHistory(), days: YEAR }, kwhBaseline: null, hwRun: null, timeZone: TZ,
  };
  const year = widgetPayload('energy', snap, { period: 'year', nowMs: at(2025, 12, 31) });
  assert.deepEqual(year.efficiency, { value: 4.2, days: 365 });
  assert.equal(year.groundHeatReturnedKwh, 800);
  const july = widgetPayload('energy', snap, { period: 'month', nowMs: at(2025, 7, 31) });
  assert.deepEqual(july.efficiency, { value: 3.2, days: 31 });
  assert.equal(july.groundHeatReturnedKwh, 800);
  const january = widgetPayload('energy', snap, { period: 'month', nowMs: at(2025, 1, 31) });
  assert.deepEqual(january.efficiency, { value: 5, days: 31 });
  assert.equal(january.groundHeatReturnedKwh, null);
  // mid-July: the month so far is under 30 days, so no figure at all
  assert.equal(widgetPayload('energy', snap, { period: 'month', nowMs: at(2025, 7, 14) }).efficiency, null);
});

/** The status report of one heat pump, as the settings page gets it. */
function reportOf1(h) {
  return statusReport({
    app: { account: null, login: 'none', events: [] },
    heatPumps: [{ name: 'Heat pump', available: true, ...h.controller.status() }],
    nowMs: h.now(),
    timeZone: TZ,
    language: 'en',
    version: '0.9.0',
  });
}

test('the status page shows the 12-month efficiency', async () => {
  const h = harness();
  assert.match(reportOf1(h).text, /; efficiency \(12 months\) not known yet\n/);
  h.caps.set('itho_efficiency', 4.2);
  assert.equal(h.controller.status().scop, 4.2);
  assert.match(reportOf1(h).text, /; efficiency \(12 months\) 4\.2\n/);
});

test('across a counter reset the 12-month efficiency keeps its last value', async () => {
  const h = harness();
  h.client.report = async () => reportFrom(YEAR);
  h.setNow(at(2026, 1, 1));
  await h.controller.pollHistory();
  const before = h.caps.get('itho_efficiency');
  assert.equal(typeof before, 'number');
  // the heating counter restarts: the 12 months now span a reset
  h.client.report = async () => reportFrom({ ...YEAR, '2026-01-01': [5, 1401, 390, 40, 13.87, 5.80] });
  h.setNow(at(2026, 1, 2));
  await h.controller.pollHistory();
  assert.equal(h.caps.get('itho_efficiency'), before);
});

test('no efficiency from a ground counter that never moves: 1.0 would be a wrong number', () => {
  const flat = Object.fromEntries(Object.entries(YEAR).map(([day, [a, b, c, d, , f]]) => [day, [a, b, c, d, 0, f]]));
  assert.equal(efficiency(flat, '2024-12-31', '2025-12-31'), null);
  assert.ok(efficiency(YEAR, '2024-12-31', '2025-12-31').value > 1);
});

test('no efficiency while Itho sends one of its counters in another unit', async () => {
  const h = harness({ now: at(2025, 12, 31, 20) });
  const report = reportFrom(YEAR);
  h.client.report = async () => report;
  await h.controller.pollHistory();
  assert.equal(typeof h.caps.get('itho_efficiency'), 'number');
  h.client.report = async () => report.map((series) => (series.dataCategory === 439 ? { ...series, dataUnit: 99 } : series));
  h.setNow(at(2026, 1, 1, 20));
  await h.controller.pollHistory();
  assert.equal(h.caps.get('itho_efficiency'), null);
});

test('both ground loop sensors at exactly 0 are no reading, also after real ones; one alone is', () => {
  const previous = { 'measure_temperature.source_in': 9.5, 'measure_temperature.source_out': 7 };
  const { values, invalid } = readMetrics(metricsOf({ T_Source_S: 0, T_Source_R: 0 }), previous);
  assert.deepEqual([values['measure_temperature.source_in'], values['measure_temperature.source_out']], [undefined, undefined]);
  assert.deepEqual(invalid.filter((n) => n.startsWith('T_Source')), [], 'nor a broken sensor');
  assert.equal(readMetrics(metricsOf({ T_Source_S: 3, T_Source_R: 0 }), previous).values['measure_temperature.source_out'], 0);
});
