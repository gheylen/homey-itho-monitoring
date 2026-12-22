'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  inWindow, checkHotWaterLow, crossedBelow, windowDay,
} = require('../lib/hotwater');
const { localDay, localHour, zonedTimeToUtc } = require('../lib/time');
const { TZ } = require('./helpers');

const at = (y, mo, d, h, mi = 0) => zonedTimeToUtc({
  year: y, month: mo, day: d, hour: h, minute: mi,
}, TZ);

const base = {
  timeZone: TZ, threshold: 40, windowStart: 17, windowEnd: 22, lastFiredDay: null,
};

test('local time uses the Homey time zone, not UTC', () => {
  const ms = at(2026, 12, 14, 0, 30); // 23:30Z the day before
  assert.equal(new Date(ms).toISOString(), '2026-12-13T23:30:00.000Z');
  assert.equal(localDay(ms, TZ), '2026-12-14');
  assert.equal(localHour(ms, TZ), 0);
  assert.equal(localHour(at(2026, 7, 1, 17), TZ), 17); // summer time
});

test('window [start, end): start included, end excluded; wraps past midnight; start = end is off', () => {
  assert.equal(inWindow(17, 17, 22), true);
  assert.equal(inWindow(21, 17, 22), true);
  assert.equal(inWindow(22, 17, 22), false);
  assert.deepEqual([21, 22, 1, 2].map((hour) => inWindow(hour, 22, 2)), [false, true, true, false], 'past midnight');
  assert.equal(inWindow(16, 17, 22), false);
  assert.equal(inWindow(23, 22, 6), true);
  assert.equal(inWindow(3, 22, 6), true);
  assert.equal(inWindow(6, 22, 6), false);
  assert.equal(inWindow(12, 22, 6), false);
  assert.equal(inWindow(5, 5, 5), false);
  assert.equal(inWindow(23, 0, 24), true);
});

test('fires inside the window when below the threshold', () => {
  const r = checkHotWaterLow({ ...base, nowMs: at(2026, 12, 14, 18), tankTop: 38.5 });
  assert.deepEqual(r, { fire: true, day: '2026-12-14' });
});

test('does not fire outside the window, or at or above the threshold', () => {
  assert.equal(checkHotWaterLow({ ...base, nowMs: at(2026, 12, 14, 16, 59), tankTop: 30 }).fire, false);
  assert.equal(checkHotWaterLow({ ...base, nowMs: at(2026, 12, 14, 22, 0), tankTop: 30 }).fire, false);
  assert.equal(checkHotWaterLow({ ...base, nowMs: at(2026, 12, 14, 18), tankTop: 40 }).fire, false);
  assert.equal(checkHotWaterLow({ ...base, nowMs: at(2026, 12, 14, 18), tankTop: null }).fire, false);
});

test('at most once per local day', () => {
  const first = checkHotWaterLow({ ...base, nowMs: at(2026, 12, 14, 17, 5), tankTop: 35 });
  assert.equal(first.fire, true);
  const again = checkHotWaterLow({
    ...base, nowMs: at(2026, 12, 14, 21, 55), tankTop: 33, lastFiredDay: first.day,
  });
  assert.equal(again.fire, false);
  const nextDay = checkHotWaterLow({
    ...base, nowMs: at(2026, 12, 15, 17, 5), tankTop: 35, lastFiredDay: first.day,
  });
  assert.deepEqual(nextDay, { fire: true, day: '2026-12-15' });
});

test('17:00 local is 16:00Z in winter: the window follows local time', () => {
  const ms = Date.parse('2026-12-14T16:30:00Z'); // 17:30 in Brussels
  assert.equal(checkHotWaterLow({ ...base, nowMs: ms, tankTop: 30 }).fire, true);
  const utcSeventeen = Date.parse('2026-12-14T21:30:00Z'); // 22:30 local, outside
  assert.equal(checkHotWaterLow({ ...base, nowMs: utcSeventeen, tankTop: 30 }).fire, false);
});

test('a window past midnight counts as the day it started', () => {
  const opts = { ...base, windowStart: 22, windowEnd: 6 };
  const late = checkHotWaterLow({ ...opts, nowMs: at(2026, 12, 14, 23), tankTop: 30 });
  assert.deepEqual(late, { fire: true, day: '2026-12-14' });
  const early = checkHotWaterLow({
    ...opts, nowMs: at(2026, 12, 15, 2), tankTop: 30, lastFiredDay: late.day,
  });
  assert.equal(early.fire, false);
  assert.equal(windowDay(at(2026, 12, 15, 2), TZ, 22, 6), '2026-12-14');
});

test('tank_top_below trigger fires only on a crossing', () => {
  assert.equal(crossedBelow(45.1, 44.9, 45), true);
  assert.equal(crossedBelow(45, 44.9, 45), true);
  assert.equal(crossedBelow(44.9, 44.5, 45), false);
  assert.equal(crossedBelow(44.9, 45.5, 45), false);
  assert.equal(crossedBelow(null, 40, 45), false);
});
