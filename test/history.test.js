'use strict';

/*
 * The kWh history keeps going when Itho fails on part of it: a backfill year
 * that keeps failing is skipped, the daily refresh does not wait for the
 * backfill, and a history that stops advancing becomes a data problem.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { IthoError, CODES } = require('../lib/errors');
const { YEAR_MINUTES, utcDayStart } = require('../lib/history');
const { Problems } = require('../lib/problems');
const { harness, reportOf } = require('./helpers');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const timeout = () => new IthoError(CODES.NETWORK, 'The request to Itho timed out');

/** Run one history step as the poller does; a failed step is swallowed (the poller logs and backs off). */
async function step(h) {
  try {
    await h.controller.pollHistory();
    return true;
  } catch {
    return false;
  }
}

test('a backfill year that fails three times is skipped and logged; the backfill goes on with the year before', async () => {
  const h = harness();
  const starts = [];
  const year = (start) => Math.round((utcDayStart('2026-12-15') - start) / (365 * DAY));
  h.client.report = async (id, opts) => {
    if (opts.logTypeId === 3) starts.push(opts.start); // an Avg retry of a year is the same request again
    if (year(opts.start) === 2) throw timeout(); // the year before last always times out
    if (year(opts.start) === 1) return [reportOf(124, [['2026-12-14', 1200]])];
    if (year(opts.start) === 3) return [reportOf(124, [['2024-06-01', 900]])];
    return [reportOf(124, [])];
  };
  for (let i = 0; i < 7; i += 1) await step(h);
  assert.deepEqual(starts.map(year), [1, 2, 2, 2, 3, 4], 'year 2 asked three times, then skipped');
  const history = h.store.get('kwhHistory');
  assert.equal(history.backfill.done, true);
  assert.deepEqual(Object.keys(history.days).sort(), ['2024-06-01', '2026-12-14']);
  assert.ok(h.logs.some((l) => /skipped the backfill year 2024-12-15 to 2025-12-15 after 3 failed requests/.test(l)), h.logs.join('\n'));
});

test('the daily refresh runs while the backfill is stuck on an older year', async () => {
  const h = harness();
  const kinds = [];
  h.client.report = async (id, opts) => {
    if (opts.logTypeId === 3) kinds.push(opts.takeMinutes === YEAR_MINUTES ? 'backfill' : 'refresh');
    if (opts.takeMinutes === YEAR_MINUTES && kinds.length > 1) throw timeout();
    const today = new Date(h.now()).toISOString().slice(0, 10);
    return [reportOf(124, [[today, 1200 + kinds.length]])];
  };
  await step(h); // the year ending today
  h.setNow(h.now() + DAY);
  await step(h);
  assert.equal(kinds[1], 'refresh', 'the next day starts with the refresh, before the stuck backfill');
  const history = h.store.get('kwhHistory');
  assert.equal(history.refreshedOn, '2026-12-15');
  assert.equal(history.backfill.done, false);
  assert.ok(history.days['2026-12-15'], 'today is in the history while the backfill still runs');
  await step(h);
  assert.equal(kinds[2], 'backfill', 'and then the backfill goes on');
});

test('after 24 hours without a successful history step, a data problem is recorded and the Flow fires; a success clears it', async () => {
  const fired = [];
  let h = null;
  const problems = new Problems({ now: () => h.now(), onLasting: (text) => fired.push(text) });
  h = harness({ problems });
  let failing = true;
  h.client.report = async () => {
    if (failing) throw timeout();
    return [reportOf(124, [['2026-12-15', 1200]])];
  };
  const start = h.now();
  while (h.now() - start < DAY - 30 * MIN) {
    await step(h);
    h.setNow(h.now() + 30 * MIN);
  }
  assert.deepEqual(problems.list().filter((p) => p.area === 'history'), [], 'not before 24 hours');
  h.setNow(start + DAY);
  await step(h);
  const stalled = problems.list().filter((p) => p.area === 'history');
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].since, start, 'since the first failed step');
  assert.deepEqual(fired, [`Energy history: ${stalled[0].what}`]);
  failing = false;
  h.setNow(h.now() + 30 * MIN);
  assert.equal(await step(h), true);
  assert.deepEqual(problems.list().filter((p) => p.area === 'history'), []);
});

test('once the backfill is done, the history is checked every hour, so yesterday is completed soon after 00:00Z', async () => {
  const h = harness();
  h.client.report = async (id, { start }) => (start > Date.parse('2026-01-01T00:00:00Z')
    ? [124, 125, 126, 123, 439, 440].map((c) => reportOf(c, [['2026-12-14', c]]))
    : [reportOf(124, [])]);
  await h.controller.pollHistory();
  await h.controller.pollHistory();
  assert.equal(h.controller.status().backfillDone, true);
  assert.ok(h.controller.historyPoller.nextDelay() <= HOUR, `${h.controller.historyPoller.nextDelay() / MIN} min`);
});
