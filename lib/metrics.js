'use strict';

const { COUNTER_CAPABILITIES } = require('./capabilities');
const { METRICS } = require('./contract');
const { CODES, IthoError } = require('./errors');
const { isNum, round } = require('./num');
const { problemTag } = require('./problems');

const V = METRICS.values;
const FL = METRICS.flags;

/*
 * Capability ← latestmetrics metric (names, ranges and absent-sensor rules
 * in lib/contract.js). Names are matched exactly: the payload also carries
 * look-alikes such as kWhCHCounter and kWhStandbyCounter, which hold other
 * values (the report history matches kWhCH, not kWhCHCounter).
 *
 * Every value must be a finite number inside a plausible range; anything
 * else (a sentinel such as -327.68, a string, null) is rejected and the
 * capability keeps its old value. Itho reports a sensor that is not fitted
 * as exactly 0 (T_CH_Supp, T_CH_Ret in a live answer), so the indoor ranges
 * exclude 0: an absent room unit must not set the zone to 0 °C. Outdoor
 * keeps 0, which is a real reading there. For the ground loop and the water
 * pressure (`zeroAbsent`) an exact 0 counts once the capability holds a
 * number: the sensor is fitted, so 0 bar is a real, alarming reading.
 *
 * Mode and setpoint use custom read-only capabilities on purpose:
 * thermostat_mode and target_temperature are control capabilities (setable,
 * with "set" Flow actions Homey generates), while this app never writes to
 * the heat pump; and hot water is not a thermostat mode.
 */
const READINGS = Object.freeze({
  'measure_temperature.room': V.room,
  'measure_temperature.tank_top': V.tankTop,
  'measure_temperature.tank_bottom': V.tankBottom,
  'measure_temperature.outdoor': V.outdoor,
  'measure_temperature.source_in': V.sourceIn,
  'measure_temperature.source_out': V.sourceOut,
  itho_water_pressure: V.pressure,
  itho_setpoint: V.setpoint,
  itho_hot_water_litres: V.hotWaterLitres,
});

/**
 * The electric backup heater, per circuit: a 0/1 flag, a running-hours
 * counter and a starts counter. Circuit ids are the mode ids, so they share
 * the mode names.
 */
const HEATER = Object.freeze({
  heating: { flag: FL.heaterCh, hours: V.heaterHours, starts: V.heaterStarts },
  hot_water: { flag: FL.heaterDhw, hours: V.heaterHoursDhw, starts: V.heaterStartsDhw },
});

/** A clock may be a little off. */
const FUTURE_MS = 10 * 60 * 1000;

/** Cumulative electrical kWh per mode, in COUNTER_CAPABILITIES order; `meter_power` is their total. */
const COUNTER_METRICS = Object.freeze([V.kwhHeating, V.kwhHotWater, V.kwhCooling, V.kwhStandby]);

/** Sensors: once one gave a real value, an exact 0 outside its range is a broken one. */
const READING_NAMES = Object.freeze(Object.values(READINGS).map(({ name }) => name));

/** Capabilities that each hold one metric's value: capability → metric name. */
const SINGLE_METRIC = Object.freeze(Object.fromEntries([
  ...Object.entries(READINGS).map(([capability, metric]) => [capability, metric.name]),
  ...COUNTER_CAPABILITIES.map((capability, i) => [capability, COUNTER_METRICS[i].name]),
]));

/** 0/1 flags behind itho_mode and itho_compressor. */
const FLAGS = Object.freeze({
  dhw: FL.dhwMode, ch: FL.chMode, fc: FL.fcMode, compressorCh: FL.compressorCh, compressorDhw: FL.compressorDhw,
});

/**
 * What a heat pump's warning names when a metric stopped giving usable
 * values (locale `values.<group>`): every metric in lib/contract.js is in one group.
 */
const VALUE_GROUPS = Object.freeze([
  ['room', [V.room]],
  ['setpoint', [V.setpoint]],
  ['outdoor', [V.outdoor]],
  ['tank', [V.tankTop, V.tankBottom]],
  ['ground', [V.sourceIn, V.sourceOut]],
  ['pressure', [V.pressure]],
  ['hot_water_use', [V.hotWaterLitres]],
  ['energy', COUNTER_METRICS],
  ['mode', Object.values(FLAGS)],
  ['backup_heater', [FL.heaterCh, FL.heaterDhw, V.heaterHours, V.heaterStarts, V.heaterHoursDhw, V.heaterStartsDhw]],
].map(([group, list]) => [group, Object.freeze(list.map((m) => m.name))]));

/** The groups (in VALUE_GROUPS order) that hold one of these metric names. */
function valueGroups(names) {
  const set = new Set(names);
  return VALUE_GROUPS.filter(([, list]) => list.some((name) => set.has(name))).map(([group]) => group);
}

function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Metrics for one device from a latestmetrics answer, as a Map of
 * name → `{ value, timeStamp }`; `value` is a finite number or null. The
 * answer's per-device `state` says nothing about availability (it can read
 * "Offline" while the values are a minute old) and is ignored.
 */
function parseLatestMetrics(json, deviceId) {
  const shape = (what) => new IthoError(CODES.BAD_RESPONSE, `latestmetrics: ${what}`, { problem: problemTag('live', `latestmetrics: ${what}`) });
  const results = json && typeof json === 'object' ? json.results : null;
  if (!results || typeof results !== 'object') throw shape('the answer has no results object');
  const key = Object.keys(results).find((k) => k.toLowerCase() === String(deviceId).toLowerCase());
  const entry = key ? results[key] : null;
  if (!entry) throw new IthoError(CODES.BAD_RESPONSE, 'latestmetrics: no metrics for this device');
  if (!Array.isArray(entry.metrics)) throw shape('a heat pump\'s entry has no metrics list');
  // Seen during Itho's maintenance: an outage, not a change, so it counts as a failed poll.
  if (entry.metrics.length === 0) throw new IthoError(CODES.BAD_RESPONSE, 'latestmetrics: an empty metrics list', { transient: true });
  const metrics = new Map();
  for (const m of entry.metrics) {
    if (!m || typeof m.name !== 'string' || m.name === '') continue;
    metrics.set(m.name, { value: toNumber(m.value), timeStamp: toNumber(m.timeStamp) });
  }
  if (metrics.size === 0) throw shape('no metric has a name');
  return metrics;
}

/**
 * hot_water if DhwMode, else heating if ChMode, else cooling if FcMode, else
 * standby (no demand: Itho calls it TimeModeOff). A flag is undefined when
 * this heat pump never reported it, and null when it did but not now: then the
 * mode is null as well, unless a flag that comes first already decides it.
 */
function deriveMode({ dhw, ch, fc }) {
  const flags = [['hot_water', dhw], ['heating', ch], ['cooling', fc]];
  if (flags.every(([, on]) => on === undefined)) return null;
  const [mode, on] = flags.find(([, flag]) => flag || flag === null) || ['standby', true];
  return on ? mode : null;
}

/** Whether any of the flags is on; null when none is known, or when one that could be on is not known now. */
function anyOn(flags) {
  if (flags.includes(true)) return true;
  return flags.includes(null) || flags.every((flag) => flag === undefined) ? null : false;
}

/**
 * Whether a new reading of a cumulative counter is accepted: it may grow,
 * or drop below half its old value (a counter reset, which Homey Energy sees as
 * a lower meter). A smaller drop is a glitch and keeps the old value; one that
 * lasts an hour is reported (lib/wpu.js _checkLive).
 */
function acceptCumulative(previous, next) {
  if (!isNum(previous)) return true;
  return next >= previous || next < previous / 2;
}

/**
 * Validated capability values from parsed metrics:
 * `{ values, missing, invalid, rejected, heater, flagsSeen }`. `missing`
 * lists metric names absent from the answer, `invalid` those present with an
 * unusable value, `rejected` counters that went backwards. Their capabilities
 * are left out of `values`, so they keep their old value.
 *
 * `heater` is `{ heating, hot_water }`, each `{ on, starts, hours }` (null
 * where unknown), for the backup-heater trigger.
 *
 * `previous` holds the current capability values, and `heater` the stored
 * heater state (lib/alerts.js). The total `meter_power` uses a previous
 * value for a counter that is unusable now, and is left out while an
 * unusable counter has none. A counter that reads exactly 0 while its
 * previous value was above 0 is a glitch, not a reset (Itho's kWh counters
 * never restarted; its hour counters restarted once, all at the same time). An
 * hour counter at 0 is a restart when the other circuit's restarted too.
 *
 * `previous.flagsSeen` names the 0/1 flags this heat pump has reported before
 * (returned as `flagsSeen`, with those of this answer): only such a flag is
 * missed when it is gone. `previous.missing` names what the answer before
 * lacked: a first total waits until the same counters are missing twice, or
 * one that comes later would read as energy used.
 */
function readMetrics(metrics, previous = {}) {
  const values = {};
  const missing = [];
  const invalid = [];
  const rejected = [];
  const check = (name, min, max) => {
    const m = metrics.get(name);
    if (!m) {
      missing.push(name);
      return null;
    }
    if (!isNum(m.value) || m.value < min || m.value > max) {
      invalid.push(name);
      return null;
    }
    return m.value;
  };
  const flagsSeen = new Set(previous.flagsSeen || []);
  const flag = ({ name }) => {
    const m = metrics.get(name);
    if (m && (m.value === 0 || m.value === 1)) {
      flagsSeen.add(name);
      return m.value === 1;
    }
    (m ? invalid : missing).push(name);
    return flagsSeen.has(name) ? null : undefined;
  };
  const counter = ({ name, min, max }, before) => {
    const v = check(name, min, max);
    if (v !== 0 || !isNum(before) || before <= 0) return v;
    invalid.push(name);
    return null;
  };

  // after a gap in its data Itho sends both ground sensors as exactly 0 until the next run (seen twice): no reading
  const ground = [V.sourceIn.name, V.sourceOut.name];
  const noGround = ground.every((name) => (metrics.get(name) || {}).value === 0);

  for (const [capability, {
    name, min, max, zeroAbsent,
  }] of Object.entries(READINGS)) {
    let v = check(name, min, max);
    if (noGround && ground.includes(name) && isNum(previous[capability])) continue;
    if (v === 0 && zeroAbsent && !isNum(previous[capability])) {
      invalid.push(name);
      v = null;
    }
    if (v !== null) values[capability] = round(v, 2);
  }

  let total = 0;
  let fresh = 0;
  let complete = true;
  COUNTER_CAPABILITIES.forEach((capability, i) => {
    const metric = COUNTER_METRICS[i].name;
    const before = previous[capability];
    let v = counter(COUNTER_METRICS[i], before);
    if (v !== null && !acceptCumulative(before, v)) {
      rejected.push(metric);
      v = null;
    }
    if (v !== null) {
      values[capability] = round(v, 2);
      total += v;
      fresh += 1;
    } else if (isNum(before)) {
      total += before;
    } else if (!missing.includes(metric) || (!isNum(previous.meter_power) && !(previous.missing || []).includes(metric))) {
      // unusable with nothing to fall back on, or perhaps only missing this once: the total would jump later
      complete = false;
    }
    // a counter this model never reports is simply not part of the total
  });
  if (fresh > 0 && complete) values.meter_power = round(total, 2);

  const flags = Object.fromEntries(Object.entries(FLAGS).map(([key, metric]) => [key, flag(metric)]));
  const mode = deriveMode(flags);
  if (mode !== null) values.itho_mode = mode;
  const compressor = anyOn([flags.compressorCh, flags.compressorDhw]);
  if (compressor !== null) values.itho_compressor = compressor;

  const heater = {};
  const heaterOn = [];
  const hoursRestarted = Object.entries(HEATER).some(([circuit, { hours: { name } }]) => {
    const m = metrics.get(name);
    const before = previous.heater && previous.heater[circuit] ? previous.heater[circuit].hours : null;
    return Boolean(m) && isNum(m.value) && m.value > 0 && isNum(before) && m.value < before;
  });
  let hours = 0;
  let hoursSeen = 0;
  let hoursOk = true;
  for (const [circuit, { flag: flagMetric, hours: hoursMetric, starts }] of Object.entries(HEATER)) {
    const on = flag(flagMetric);
    heaterOn.push(on);
    const before = (previous.heater && previous.heater[circuit]) || {};
    const h = hoursRestarted ? check(hoursMetric.name, hoursMetric.min, hoursMetric.max) : counter(hoursMetric, before.hours);
    if (h !== null) {
      hours += h;
      hoursSeen += 1;
    } else if (!missing.includes(hoursMetric.name) || isNum(before.hours)) hoursOk = false;
    heater[circuit] = { on: on ?? null, starts: counter(starts, before.starts), hours: h };
  }
  const backupHeater = anyOn(heaterOn);
  if (backupHeater !== null) values.itho_backup_heater = backupHeater;
  // a counter that went down restarted (Itho's did, on one day for all of them): the sum follows it
  if (hoursSeen > 0 && hoursOk) values.itho_backup_heater_hours = round(hours, 2);

  return {
    values, missing, invalid, rejected, heater, flagsSeen: [...flagsSeen],
  };
}

/** The oldest timestamp among the kWh counter metrics: when all counters were last current, or null. */
function countersTimestamp(metrics) {
  let oldest = null;
  for (const { name } of COUNTER_METRICS) {
    const m = metrics.get(name);
    if (m && Number.isFinite(m.timeStamp) && (oldest === null || m.timeStamp < oldest)) oldest = m.timeStamp;
  }
  return oldest;
}

/** Newest metric timestamp (ms): how old Itho's values are. One from the future (a wrong clock somewhere) says nothing about that. */
function newestTimestamp(metrics, now = Infinity) {
  let newest = null;
  for (const m of metrics.values()) {
    if (Number.isFinite(m.timeStamp) && m.timeStamp <= now + FUTURE_MS && (newest === null || m.timeStamp > newest)) newest = m.timeStamp;
  }
  return newest;
}

module.exports = {
  FLAGS,
  READING_NAMES,
  SINGLE_METRIC,
  VALUE_GROUPS,
  countersTimestamp,
  parseLatestMetrics,
  valueGroups,
  readMetrics,
  acceptCumulative,
  newestTimestamp,
};
