'use strict';

const { isNum } = require('./num');

/**
 * The low water pressure alert and the backup-heater start alert. Both keep
 * their state in the device store (`pressureLow`, `heater`), so an app
 * restart neither repeats nor loses an alert.
 */

/** After a low-pressure alert, the pressure must rise above the limit by more than this before the next one. */
const PRESSURE_REARM_BAR = 0.2;
const DEFAULT_PRESSURE_LIMIT = 1.0;
const PRESSURE_LIMIT_MIN = 0.5;
const PRESSURE_LIMIT_MAX = 2.0;

/**
 * The water pressure alert: `{ fire, state }`. It fires once when the
 * pressure is below the limit, then waits until the pressure is above the
 * limit + 0.2 bar before it can fire again; with another limit, until it is not
 * below that one. Without a stored state it is armed, so a pressure that is
 * already low at the first reading is reported.
 */
function checkPressureLow({ pressure, limit, state }) {
  const armed = state ? state.armed : true;
  if (armed && pressure < limit) return { fire: true, state: { armed: false, limit } };
  const otherLimit = Boolean(state) && state.limit !== undefined && state.limit !== limit;
  const rearmAbove = Math.round((limit + PRESSURE_REARM_BAR) * 100) / 100;
  if (!armed && (pressure > rearmAbove || (otherLimit && pressure >= limit))) return { fire: false, state: { armed: true, limit } };
  // a limit that changed while the pressure stays below it has not been answered yet
  return { fire: false, state: { armed, limit: otherLimit && !armed ? state.limit : limit } };
}

const CIRCUITS = Object.freeze(['heating', 'hot_water']);

/**
 * Backup-heater starts since the last reading: `{ started, state }`, where
 * `started` lists circuits ('heating', 'hot_water') and `state` is
 * `{ heating: { on, starts, hours }, hot_water: { on, starts, hours } }`.
 *
 * A circuit started when its starts counter rose; that also catches a run
 * shorter than the poll interval. A counter that went down was reset
 * (Itho's restarted from 0 once): never a run. Only a heat pump that never
 * reported the counter falls back to its flag going from 0 to 1. Without a
 * stored state nothing fires: like every change trigger it needs a known
 * previous value. lib/metrics.js already drops a counter's glitch to 0.
 */
function detectHeaterStarts(previous, current) {
  const started = [];
  const state = {};
  for (const circuit of CIRCUITS) {
    const before = (previous && previous[circuit]) || { on: null, starts: null, hours: null };
    const now = (current && current[circuit]) || { on: null, starts: null, hours: null };
    if (previous) {
      if (isNum(now.starts) && isNum(before.starts)) {
        if (now.starts > before.starts) started.push(circuit);
      } else if (!isNum(now.starts) && !isNum(before.starts) && now.on === true && before.on === false) {
        started.push(circuit);
      }
    }
    state[circuit] = {
      on: now.on !== null ? now.on : before.on,
      starts: isNum(now.starts) ? now.starts : before.starts,
      hours: isNum(now.hours) ? now.hours : before.hours,
    };
  }
  return { started, state };
}

module.exports = {
  DEFAULT_PRESSURE_LIMIT,
  PRESSURE_LIMIT_MIN,
  PRESSURE_LIMIT_MAX,
  checkPressureLow,
  detectHeaterStarts,
};
