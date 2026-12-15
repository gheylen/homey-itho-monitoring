'use strict';

const { isNum, round } = require('./num');
const {
  dayNumber, localDay, zonedTimeToUtc,
} = require('./time');

/**
 * Energy per period from cumulative counters: the differences between
 * consecutive counter values. Order of the four values everywhere:
 * [heating, hot_water, cooling, standby].
 *
 * A history point labelled D is the counter at the END of day D (the day's
 * Max; see lib/history.js), so the step that ends at point D is day D's
 * energy. Today's point is partial, so the live counters replace it. Over a
 * gap (missing days) the step's energy lands in the period where the gap
 * ends, and that period is marked.
 */

const CATEGORIES = Object.freeze(['heating', 'hot_water', 'cooling', 'standby']);
const PERIODS = Object.freeze(['month', 'year', 'all']);

/**
 * Sorted samples `{ label, values }` from the stored days plus the live
 * counters, which replace the stored point of their own (UTC) day: that
 * point holds the day so far, and the live values are newer. A live value
 * that is missing keeps the stored one.
 */
function buildSamples(days, live) {
  const stored = days || {};
  const liveLabel = live && Array.isArray(live.values) && isNum(live.atMs) ? new Date(live.atMs).toISOString().slice(0, 10) : null;
  const samples = Object.keys(stored).filter((label) => label !== liveLabel).map((label) => ({ label, values: stored[label] }));
  if (liveLabel) {
    const old = Array.isArray(stored[liveLabel]) ? stored[liveLabel] : [];
    samples.push({ label: liveLabel, values: live.values.map((v, i) => (isNum(v) ? v : (old[i] ?? null))), live: true });
  }
  return samples.sort((a, b) => (a.label < b.label ? -1 : 1));
}

/**
 * Steps between consecutive values, per category:
 * `{ day, category, kwh, gap, reset }`. `day` is the day the step ends on,
 * the last day it covers. A counter that drops is a reset: its new value counts when it fell
 * below half the old one, else the step counts as zero. An exact 0 after a
 * value above 0 is a missing reading, not a reset (lib/metrics.js readMetrics).
 */
function energySteps(samples) {
  const steps = [];
  const last = [null, null, null, null];
  for (const s of samples) {
    for (let i = 0; i < CATEGORIES.length; i++) {
      const v = s.values ? s.values[i] : null;
      const prev = last[i];
      if (!isNum(v) || (v === 0 && prev && prev.v > 0)) continue;
      if (prev) {
        const span = dayNumber(s.label) - dayNumber(prev.label);
        let kwh = v - prev.v;
        let reset = false;
        if (kwh < 0) {
          reset = true;
          kwh = v < prev.v / 2 ? v : 0;
        }
        steps.push({
          day: s.label, category: i, kwh, gap: span > 1, reset,
        });
      }
      last[i] = { label: s.label, v };
    }
  }
  return steps;
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function bucketKeys(period, today, firstLabel) {
  const [y, m] = today.split('-').map(Number);
  if (period === 'month') {
    const n = daysInMonth(y, m);
    return Array.from({ length: n }, (_, i) => `${today.slice(0, 7)}-${String(i + 1).padStart(2, '0')}`);
  }
  if (period === 'year') {
    const keys = [];
    for (let k = 11; k >= 0; k--) {
      const d = new Date(Date.UTC(y, m - 1 - k, 1));
      keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    }
    return keys;
  }
  const firstYear = firstLabel ? Number(firstLabel.slice(0, 4)) : y;
  const keys = [];
  for (let year = Math.min(firstYear, y); year <= y; year++) keys.push(String(year));
  return keys;
}

function keyOf(period, day) {
  if (period === 'month') return day;
  if (period === 'year') return day.slice(0, 7);
  return day.slice(0, 4);
}

/**
 * Buckets for a widget period: 'month' (this month by day), 'year' (the last
 * 12 months by month) or 'all' (every year by year). Returns
 * `{ period, today, buckets: [{ key, values, gap, reset, current }], totals, shares, first }`;
 * a bucket's value is null for a category without any step in it. Days are
 * UTC dates, as in the history (lib/history.js), so `today` is the UTC day.
 */
function aggregateEnergy({
  days, live, period = 'year', nowMs,
}) {
  const p = PERIODS.includes(period) ? period : 'year';
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const samples = buildSamples(days, live);
  const first = samples.length ? samples[0].label : null;
  const buckets = new Map(bucketKeys(p, today, first).map((key) => [key, {
    key, values: [null, null, null, null], gap: false, reset: false, current: key === keyOf(p, today),
  }]));
  for (const step of energySteps(samples)) {
    const bucket = buckets.get(keyOf(p, step.day));
    if (!bucket) continue;
    bucket.values[step.category] = (bucket.values[step.category] || 0) + step.kwh;
    if (step.gap) bucket.gap = true;
    if (step.reset) bucket.reset = true;
  }
  const list = [...buckets.values()].map((b) => ({ ...b, values: b.values.map((v) => (v === null ? null : round(v))) }));
  const totals = [0, 1, 2, 3].map((i) => round(list.reduce((sum, b) => sum + (b.values[i] || 0), 0)));
  const sum = totals.reduce((a, b) => a + b, 0);
  const shares = sum > 0 ? totals.map((t) => round((t / sum) * 100, 1)) : null;
  return {
    period: p, today, buckets: list, totals, shares, first,
  };
}

/**
 * The counters at the start of the local day, kept by the app: the first
 * values seen each local day. A new day starts only with data Itho stamped
 * after local midnight (`dataAtMs`): values from before it still belong to
 * the day before. A category missing at that moment is filled in the first
 * time it shows up.
 */
function updateDayBaseline(baseline, {
  nowMs, timeZone, counters, dataAtMs,
}) {
  const day = localDay(nowMs, timeZone);
  if (baseline && baseline.day === day && Array.isArray(baseline.values)) {
    if (!baseline.values.some((v, i) => !isNum(v) && isNum(counters[i]))) return baseline;
    const filled = baseline.values.map((v, i) => {
      if (isNum(v)) return v;
      return isNum(counters[i]) ? counters[i] : null;
    });
    return { ...baseline, values: filled };
  }
  if (isNum(dataAtMs) && localDay(dataAtMs, timeZone) !== day) return baseline;
  return { day, at: isNum(dataAtMs) ? dataAtMs : nowMs, values: counters.map((v) => (isNum(v) ? v : null)) };
}

/**
 * kWh used today so far per category (counter now minus the baseline), or
 * null without a baseline for today. `fromMidnight` is false when the first
 * values of the day came more than 15 minutes after local midnight.
 */
function kwhToday(baseline, counters, nowMs, timeZone) {
  const day = localDay(nowMs, timeZone);
  if (!baseline || baseline.day !== day || !Array.isArray(baseline.values)) return null;
  const [y, m, d] = day.split('-').map(Number);
  const midnight = zonedTimeToUtc({ year: y, month: m, day: d }, timeZone);
  return {
    day,
    since: baseline.at,
    fromMidnight: baseline.at - midnight <= 15 * 60 * 1000,
    values: counters.map((v, i) => (isNum(v) && isNum(baseline.values[i]) ? Math.max(0, round(v - baseline.values[i])) : null)),
  };
}

module.exports = {
  PERIODS,
  buildSamples,
  energySteps,
  aggregateEnergy,
  updateDayBaseline,
  kwhToday,
};
