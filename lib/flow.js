'use strict';

/**
 * Flow-card logic that drivers/wpu/driver.js wires to the cards. Homey makes
 * cards only for a main capability, so the temperature sub-capabilities get
 * one trigger and one condition with a dropdown of these ids.
 */

/** Dropdown id of the temperature cards → capability (test/flow.test.js keeps it equal to the manifest). */
const TEMPERATURE_SENSORS = Object.freeze({
  room: 'measure_temperature.room',
  outdoor: 'measure_temperature.outdoor',
  tank_top: 'measure_temperature.tank_top',
  tank_bottom: 'measure_temperature.tank_bottom',
  source_in: 'measure_temperature.source_in',
  source_out: 'measure_temperature.source_out',
});

/** Condition `temperature_is`: the value is below or above the limit; false while it is unknown. */
function compareTemperature(value, comparison, limit) {
  const l = Number(limit);
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(l)) return false;
  return comparison === 'above' ? value > l : value < l;
}

/** Condition `mode_is`. */
function modeIs(current, wanted) {
  return current === wanted;
}

module.exports = { TEMPERATURE_SENSORS, compareTemperature, modeIs };
