'use strict';

const { isNum, round } = require('./num');
const { addDays, dayNumber } = require('./time');

/**
 * An ESTIMATE of the heat pump's efficiency (a seasonal COP) from the stored
 * daily counters (lib/history.js):
 *
 *   efficiency = (ground heat + electricity) / electricity
 *
 * Heat delivered is taken as the heat from the ground (category 439, MWh)
 * plus the electricity for heating and hot water (124 + 125, kWh). Standby
 * and cooling electricity are left out, and so is the heat passive cooling
 * puts into the ground (440).
 *
 * 439 has a resolution of 0.01 MWh (10 kWh), so only a span of at least 30
 * days gives a usable figure. Anything that makes the figure uncertain hides
 * it instead: a span under 30 days, a missing counter, a counter that went
 * down (a reset) or no electricity at all.
 */

const HEATING = 0;
const HOT_WATER = 1;
const GROUND_IN = 4;
const GROUND_OUT = 5;
const MIN_DAYS = 30;
const SCOP_DAYS = 365;
const KWH_PER_MWH = 1000;

/**
 * The change of the counters at `indices` between the first and the last
 * stored day in [from, to] that holds all of them:
 * `{ from, to, days, deltas }`, or null with fewer than two such days or when
 * one of them went down in between.
 */
function counterChange(days, indices, from, to) {
  const rows = Object.keys(days || {})
    .filter((label) => label >= from && label <= to)
    .sort()
    .map((label) => ({ label, values: days[label] }))
    .filter((row) => Array.isArray(row.values) && indices.every((i) => isNum(row.values[i])));
  if (rows.length < 2) return null;
  for (let k = 1; k < rows.length; k += 1) {
    if (indices.some((i) => rows[k].values[i] < rows[k - 1].values[i])) return null;
  }
  const first = rows[0];
  const last = rows[rows.length - 1];
  return {
    from: first.label,
    to: last.label,
    days: dayNumber(last.label) - dayNumber(first.label),
    deltas: indices.map((i) => last.values[i] - first.values[i]),
  };
}

/**
 * The efficiency between the counters at the end of day `from` and of day
 * `to`: `{ value (1 decimal), exact (2 decimals), days, groundKwh, electricKwh }`,
 * or null when it is not known well enough.
 */
function efficiency(days, from, to) {
  const change = counterChange(days, [HEATING, HOT_WATER, GROUND_IN], from, to);
  if (!change || change.days < MIN_DAYS) return null;
  const electric = change.deltas[0] + change.deltas[1];
  const ground = change.deltas[2] * KWH_PER_MWH;
  // a heat pump that takes no heat from the ground does not exist: that counter is not kept
  if (!(electric > 0) || !(ground > 0)) return null;
  const ratio = (ground + electric) / electric;
  return {
    value: round(ratio, 1), exact: round(ratio, 2), days: change.days, groundKwh: round(ground, 0), electricKwh: round(electric, 0),
  };
}

/** Heat that passive cooling put into the ground over [from, to], in kWh; null when it did not rise or is not known. */
function groundHeatReturned(days, from, to) {
  const change = counterChange(days, [GROUND_OUT], from, to);
  if (!change) return null;
  const kwh = round(change.deltas[0] * KWH_PER_MWH, 0);
  return kwh > 0 ? kwh : null;
}

/** The 12-month efficiency: the last 365 days of the history, up to its newest day that holds the counters. */
function scop12(days) {
  const labels = Object.keys(days || {})
    .filter((label) => Array.isArray(days[label]) && [HEATING, HOT_WATER, GROUND_IN].every((i) => isNum(days[label][i])))
    .sort();
  if (labels.length === 0) return null;
  const to = labels[labels.length - 1];
  return efficiency(days, addDays(to, -SCOP_DAYS), to);
}

/** The day values (lib/history.js order) the estimate rests on: without one of them it hides. */
const EFFICIENCY_INDICES = Object.freeze([HEATING, HOT_WATER, GROUND_IN]);

module.exports = {
  EFFICIENCY_INDICES, efficiency, groundHeatReturned, scop12,
};
