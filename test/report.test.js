'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { KWH_CATEGORIES } = require('../lib/history');
const { decodeReport } = require('../lib/report');

const seriesFor = (decoded, category) => decoded.find((s) => s.category === category) || null;
const { fixture } = require('./helpers');

test('report-day: category 30 (tank top) has 75 points, last ≈ 54.4 °C', () => {
  const series = seriesFor(decodeReport(fixture('report-day.json')), 30);
  assert.equal(series.unit, 30);
  assert.equal(series.points.length, 75);
  const last = series.points[series.points.length - 1];
  assert.ok(Math.abs(last.v - 54.4) < 0.005, `last value ${last.v}`);
  assert.equal(last.t, 1797245100 * 1000);
  assert.equal(series.points[0].t, 1797159600 * 1000);
  // 15-minute spacing
  assert.equal(series.points[1].t - series.points[0].t, 15 * 60 * 1000);
});

test('report-day: 62 series decoded', () => {
  assert.equal(decodeReport(fixture('report-day.json')).length, 62);
});

test('report-week: daily kWh counters, categories 123-126', () => {
  const decoded = decodeReport(fixture('report-week.json'));
  const heating = seriesFor(decoded, 124);
  const hotWater = seriesFor(decoded, 125);
  const cooling = seriesFor(decoded, 126);
  const standby = seriesFor(decoded, 123);
  assert.equal(heating.unit, 11);
  assert.deepEqual(heating.points.map((p) => p.v), [1000, 1000, 1000, 1000, 1000, 1000, 1000]);
  assert.deepEqual(hotWater.points.map((p) => p.v), [700, 701, 703, 705, 705, 706, 708]);
  assert.deepEqual(cooling.points.map((p) => p.v), [200, 202, 203, 205, 206, 208, 210]);
  assert.deepEqual(standby.points.map((p) => p.v), [15, 15, 15, 15, 15, 15, 15]);
  // one point per day
  assert.equal(hotWater.points[1].t - hotWater.points[0].t, 24 * 60 * 60 * 1000);
});

test('report: non-list input throws, ragged series are cut to the shorter array', () => {
  assert.throws(() => decodeReport({}), { code: 'bad_response' });
  const data = Buffer.alloc(8);
  data.writeFloatLE(1.5, 0);
  data.writeFloatLE(2.5, 4);
  const ts = Buffer.alloc(4);
  ts.writeUInt32LE(100, 0);
  const [s] = decodeReport([{ dataCategory: 31, data: data.toString('base64'), timeStamps: ts.toString('base64') }]);
  assert.deepEqual(s.points, [{ t: 100000, v: 1.5 }]);
});

test('a history step decodes only the six counter series of a report answer, not all of them', () => {
  const answer = fixture('report-day.json');
  assert.equal(decodeReport(answer).length, 62);
  const counters = decodeReport(answer, { categories: KWH_CATEGORIES });
  assert.deepEqual(counters.map((s) => s.category).sort(), [...KWH_CATEGORIES].sort());
});
