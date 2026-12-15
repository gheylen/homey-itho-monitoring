'use strict';

/**
 * The heat pump's capabilities, in display order. drivers/wpu/driver.compose.json
 * lists the same ids (test/capabilities.test.js keeps the two equal), and
 * WpuController#init migrates a device paired with another version to this list.
 *
 * Standard capabilities where one fits: measure_temperature sub-capabilities,
 * meter_power (total of the four counters) with one sub-capability per mode,
 * alarm_generic (on while Itho's fault log lists a fault from today or
 * yesterday). Custom ones only where none fits: see lib/metrics.js for why
 * mode and setpoint are custom. Water pressure is custom because Homey's only
 * pressure capability, measure_pressure, is atmospheric pressure in mbar.
 *
 * No main measure_temperature: Homey takes a device's main temperature as
 * the temperature of the zone it is in, and the heat pump's zone (a utility
 * room) is rarely the room its thermostat is in. The room temperature is
 * measure_temperature.room, so it never sets a zone's temperature.
 */
const CAPABILITIES = Object.freeze([
  'itho_mode',
  'itho_compressor',
  'itho_backup_heater',
  'measure_temperature.room',
  'itho_setpoint',
  'measure_temperature.outdoor',
  'measure_temperature.tank_top',
  'measure_temperature.tank_bottom',
  'measure_temperature.source_in',
  'measure_temperature.source_out',
  'itho_water_pressure',
  'itho_hot_water_litres',
  'meter_power',
  'meter_power.heating',
  'meter_power.hot_water',
  'meter_power.cooling',
  'meter_power.standby',
  'itho_backup_heater_hours',
  'itho_efficiency',
  'alarm_generic',
  'itho_last_fault',
]);

/** Cumulative kWh per mode, in the order of the report categories in lib/history.js (124, 125, 126, 123). */
const COUNTER_CAPABILITIES = Object.freeze([
  'meter_power.heating',
  'meter_power.hot_water',
  'meter_power.cooling',
  'meter_power.standby',
]);

module.exports = { CAPABILITIES, COUNTER_CAPABILITIES };
