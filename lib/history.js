'use strict';

const { REPORT } = require('./contract');
const { round } = require('./num');
const { DAY_MS } = require('./time');
const { problem } = require('./problems');

/**
 * Daily history of the cumulative counters, kept per device in its store as
 * `{ days: { 'YYYY-MM-DD': [heating, hot_water, cooling, standby, ground_in, ground_out] }, backfill, refreshedOn,
 * refreshTriedAt, failingSince }`.
 *
 * Source: the report endpoint, one point per day stamped at 00:00Z; the label
 * is that UTC date. The categories are in lib/contract.js REPORT, in the
 * order of a day's values. Categories 124 (heating), 125 (hot water), 126 (cooling)
 * and 123 (standby) are electrical kWh. 439 (MwhSourceSupply) and 440
 * (MwhSourceReturn) are ground-loop heat in MWh, 0.01 resolution: from
 * monthly steps in 2025, 439 rises with heating and hot water every month,
 * 440 only in cooling months, so 439 is heat taken from the ground and 440
 * heat put into it by passive cooling (lib/efficiency.js).
 *
 * The counters are requested with logTypeId=3 (Max). For a counter that only
 * rises, the Max over a day is its value at the end of that day, whatever
 * the request window, so a day's energy is its Max minus the Max of the day
 * before (lib/energy.js). The portal itself asks for logTypeId=2 (Avg),
 * which is neither the start nor the end of a day and changes with the
 * request window. A Max answer without a series for a counter category is
 * requested again with logTypeId=2, and that category taken from the Avg
 * answer (lib/wpu.js logs it once).
 *
 * Backfill walks back from today ONE YEAR PER REQUEST (take=525600 minutes;
 * a longer request outlasts the request deadline) until a year holds no data. A year whose
 * request fails three times while Itho otherwise answers is skipped (lib/wpu.js logs it);
 * an outage never skips one. A backfill that ended without a single day (Itho
 * answered empty, as in maintenance) starts again once a refresh brings a day.
 * An empty year right before a year that is full from its first days is asked
 * again, hourly, up to EMPTY_MAX_TRIES times: a history rarely starts just there. A daily refresh
 * fetches from the last stored day (at least the last 3 days), so days
 * missed while the app was off are filled in, not left as gaps. The refresh
 * does not wait for the backfill: while that runs, it goes first once a day,
 * and again at most once an hour until today's point is in.
 */

const KWH_CATEGORIES = Object.freeze(REPORT.categories.map((c) => c.id));
const KWH_NAMES = Object.freeze(Object.fromEntries(REPORT.categories.map((c, i) => [
  c.id, ['heating', 'hot water', 'cooling', 'standby', 'ground heat taken', 'ground heat returned'][i],
])));
const YEAR_MINUTES = 525600;
const REFRESH_DAYS = 3;
const MAX_BACKFILL_WINDOWS = 15;
/** Failed requests for one backfill year before it is skipped. */
const WINDOW_MAX_FAILURES = 3;
/** How often a year is asked that answers empty although the stored days reach up to it. */
const EMPTY_MAX_TRIES = 4;
const EMPTY_ADJACENT_MS = 7 * DAY_MS;
/** While the backfill runs, a refresh that did not bring today's point is tried again after this long. */
const REFRESH_RETRY_MS = 60 * 60 * 1000;

function utcDayLabel(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcDayStart(label) {
  return Date.parse(`${label}T00:00:00Z`);
}

function emptyHistory() {
  return {
    days: {},
    backfill: {
      done: false, nextEnd: null, windows: 0, failures: 0,
    },
    refreshedOn: null,
    refreshTriedAt: null,
    failingSince: null,
  };
}

function normalizeHistory(history) {
  if (!history || typeof history !== 'object' || !history.days || !history.backfill) return emptyHistory();
  return history;
}

/**
 * The next report request, or null when nothing is due:
 * `{ kind: 'backfill' | 'refresh', start (epoch ms), takeMinutes }`.
 * The first backfill year ends today, so it serves as the first refresh.
 */
function nextHistoryRequest(history, nowMs) {
  const h = normalizeHistory(history);
  const refreshTriedAt = Number.isFinite(h.refreshTriedAt) ? h.refreshTriedAt : null;
  const today = utcDayLabel(nowMs);
  const backfilling = !h.backfill.done;
  const refreshDue = h.refreshedOn !== today
    && (!backfilling || (h.backfill.windows > 0 && (refreshTriedAt === null || nowMs - refreshTriedAt >= REFRESH_RETRY_MS)));
  if (backfilling && !refreshDue) {
    const end = Number.isFinite(h.backfill.nextEnd) ? h.backfill.nextEnd : utcDayStart(today) + DAY_MS;
    return { kind: 'backfill', start: end - YEAR_MINUTES * 60 * 1000, takeMinutes: YEAR_MINUTES };
  }
  if (refreshDue) {
    const end = utcDayStart(today) + DAY_MS;
    const labels = Object.keys(h.days).sort();
    const last = labels.length > 0 ? utcDayStart(labels[labels.length - 1]) : end;
    const start = Math.max(Math.min(last, utcDayStart(today) - REFRESH_DAYS * DAY_MS), end - YEAR_MINUTES * 60 * 1000);
    return { kind: 'refresh', start, takeMinutes: Math.round((end - start) / 60000) };
  }
  return null;
}

function emptyDay() {
  return KWH_CATEGORIES.map(() => null);
}

/** Daily counter values from a decoded report: Map label → [h, hw, c, sb, gin, gout] (null where a category has no point). */
function kwhPointsFromReport(decoded) {
  const points = new Map();
  KWH_CATEGORIES.forEach((category, index) => {
    const series = decoded.find((s) => s.category === category);
    if (!series) return;
    for (const p of series.points) {
      if (!Number.isFinite(p.v)) continue;
      const label = utcDayLabel(p.t);
      if (!points.has(label)) points.set(label, emptyDay());
      points.get(label)[index] = round(p.v);
    }
  });
  return points;
}

/** Whether the stored days reach back to the end of `request`'s window, so an empty answer for it is unlikely to be the truth. */
function daysReach(h, request) {
  const [first] = Object.keys(h.days).sort();
  return first !== undefined && utcDayStart(first) - (request.start + request.takeMinutes * 60 * 1000) <= EMPTY_ADJACENT_MS;
}

/** The backfill moves on to the year before `request`; it is done after an empty year or the last one. */
function nextWindow(h, request, empty) {
  h.backfill.windows += 1;
  h.backfill.nextEnd = request.start;
  if (empty || h.backfill.windows >= MAX_BACKFILL_WINDOWS) h.backfill.done = true;
}

/**
 * Merge a decoded report answer into the history. A day whose counters are
 * all zero or missing (before installation) is not kept. A backfill window
 * without any data ends the backfill. A refresh counts as done for today only
 * once today's point is in, so a refresh run before Itho wrote it is retried.
 */
function applyHistoryResponse(history, request, decoded, nowMs) {
  const h = structuredClone(normalizeHistory(history));
  const foundNothing = h.backfill.done && Object.keys(h.days).length === 0;
  let useful = 0;
  for (const [label, values] of kwhPointsFromReport(decoded)) {
    if (values.every((v) => v === null || v <= 0)) continue;
    const old = Array.isArray(h.days[label]) ? h.days[label] : emptyDay();
    h.days[label] = values.map((v, i) => (v !== null ? v : (old[i] ?? null)));
    useful += 1;
  }
  const today = utcDayLabel(nowMs);
  h.failingSince = null;
  if (request.kind === 'backfill') {
    const empties = useful === 0 && daysReach(h, request) ? (h.backfill.empties || 0) + 1 : 0;
    h.backfill.empties = empties < EMPTY_MAX_TRIES ? empties : 0;
    if (h.backfill.empties === 0) nextWindow(h, request, useful === 0);
    h.backfill.failures = 0;
  } else {
    h.refreshTriedAt = nowMs;
    if (foundNothing && useful > 0) h.backfill = emptyHistory().backfill;
  }
  // a refresh, or a backfill year that ends after today, holds today's point once Itho wrote it
  const end = request.start + request.takeMinutes * 60 * 1000;
  if (h.days[today] && end > utcDayStart(today)) h.refreshedOn = today;
  return { history: h, points: useful };
}

/**
 * A failed history step: `{ history, skipped }`. `failingSince` keeps when
 * the first failure since the last success happened. When `counts`, a
 * failed backfill year counts towards its skip; `skipped` is true when this
 * failure skipped it. An `outage` says nothing about the year, so the
 * failures counted before it are forgotten.
 */
function applyHistoryFailure(history, request, nowMs, { counts = true, outage = false } = {}) {
  const h = structuredClone(normalizeHistory(history));
  if (!Number.isFinite(h.failingSince)) h.failingSince = nowMs;
  let skipped = false;
  if (request.kind === 'refresh') h.refreshTriedAt = nowMs;
  if (request.kind === 'backfill' && outage) h.backfill.failures = 0;
  else if (request.kind === 'backfill' && counts) {
    h.backfill.failures = (Number.isInteger(h.backfill.failures) ? h.backfill.failures : 0) + 1;
    if (h.backfill.failures >= WINDOW_MAX_FAILURES) {
      nextWindow(h, request, false);
      h.backfill.failures = 0;
      skipped = true;
    }
  }
  return { history: h, skipped };
}

function hasPoints(series) {
  return Boolean(series) && series.points.some((p) => Number.isFinite(p.v));
}

/** Counter categories a stored day holds a value for: this heat pump reports them. */
function knownCounters(history) {
  const rows = Object.values(normalizeHistory(history).days).filter(Array.isArray);
  return KWH_CATEGORIES.filter((_, i) => rows.some((values) => Number.isFinite(values[i])));
}

/**
 * A report answer (after the Avg fallback) against lib/contract.js:
 * `{ problems, unusable }`. A counter category in `known` (knownCounters)
 * without points, or any with another unit, is a problem; `unusable` lists
 * those ids. A category this heat pump never reported (a model without
 * cooling) is not a problem, as with the live values. An answer without any
 * point (a window before installation) says nothing.
 */
function reportProblems(decoded, known = KWH_CATEGORIES) {
  const problems = [];
  const unusable = [];
  if (!decoded.some(hasPoints)) return { problems, unusable };
  for (const { id, unit } of REPORT.categories) {
    const series = decoded.find((s) => s.category === id);
    const name = KWH_NAMES[id];
    if (!hasPoints(series)) {
      if (!known.includes(id)) continue;
      problems.push(problem('category_missing', { id, name }));
    } else if (series.unit !== unit) {
      problems.push(problem('category_unit', {
        id, name, unit: String(series.unit).slice(0, 20), expected: unit,
      }));
    } else continue;
    unusable.push(id);
  }
  return { problems, unusable };
}

/** Counter categories without a usable series in a decoded report. */
function missingCounters(decoded) {
  return KWH_CATEGORIES.filter((category) => !hasPoints(decoded.find((s) => s.category === category)));
}

/**
 * The Max answer, with each category in `missing` taken from the Avg answer
 * where that has it: `{ decoded, fellBack }` (the categories taken from Avg).
 */
function withAvgFallback(max, avg, missing) {
  const fellBack = missing.filter((category) => hasPoints(avg.find((s) => s.category === category)));
  return {
    decoded: [...max.filter((s) => !fellBack.includes(s.category)), ...avg.filter((s) => fellBack.includes(s.category))],
    fellBack,
  };
}

function historyStats(history) {
  const h = normalizeHistory(history);
  const labels = Object.keys(h.days).sort();
  return {
    days: labels.length,
    first: labels[0] || null,
    last: labels[labels.length - 1] || null,
    backfillDone: h.backfill.done,
  };
}

module.exports = {
  KWH_CATEGORIES,
  KWH_NAMES,
  WINDOW_MAX_FAILURES,
  YEAR_MINUTES,
  applyHistoryFailure,
  knownCounters,
  missingCounters,
  reportProblems,
  withAvgFallback,
  utcDayStart,
  emptyHistory,
  normalizeHistory,
  nextHistoryRequest,
  kwhPointsFromReport,
  applyHistoryResponse,
  historyStats,
};
