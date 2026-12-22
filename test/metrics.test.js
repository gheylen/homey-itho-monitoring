'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FLAGS, parseLatestMetrics, readMetrics, acceptCumulative, newestTimestamp,
} = require('../lib/metrics');
const { METRICS } = require('../lib/contract');
const { DEVICE_ID, fixture } = require('./helpers');

const json = fixture('latestmetrics.json');

function metricsOf(pairs) {
  return new Map(Object.entries(pairs).map(([name, value]) => [name, { value, timeStamp: 0 }]));
}

function modeOf(pairs) {
  return readMetrics(metricsOf(pairs)).values.itho_mode;
}

function compressorOf(pairs) {
  return readMetrics(metricsOf(pairs)).values.itho_compressor;
}

test('latestmetrics fixture: 102 metrics parsed for the device', () => {
  const m = parseLatestMetrics(json, DEVICE_ID);
  assert.equal(m.size, 102);
  assert.equal(m.get('T_BoilTop').value, 54.5);
});

test('latestmetrics fixture: every capability from its exact metric', () => {
  const m = parseLatestMetrics(json, DEVICE_ID);
  // kWhCHCounter sits next to kWhCH in the answer; the report history matches kWhCH.
  assert.equal(m.get('kWhCHCounter').value, 1198);
  const { values, missing, invalid } = readMetrics(m);
  assert.deepEqual(values, {
    'measure_temperature.room': 22,
    'measure_temperature.tank_top': 54.5,
    'measure_temperature.tank_bottom': 52.5,
    'measure_temperature.outdoor': 6.5,
    'measure_temperature.source_in': 18,
    'measure_temperature.source_out': 12,
    itho_water_pressure: 1.4,
    itho_setpoint: 21,
    itho_hot_water_litres: 180.5,
    'meter_power.heating': 1200,
    'meter_power.hot_water': 800,
    'meter_power.cooling': 300,
    'meter_power.standby': 20,
    meter_power: 2320,
    itho_mode: 'standby',
    itho_compressor: false,
    itho_backup_heater: false,
    itho_backup_heater_hours: 0,
  });
  assert.deepEqual(missing, []);
  assert.deepEqual(invalid, []);
});

test('the device key is matched case-insensitively; a missing device is a bad response', () => {
  const upper = { results: { [DEVICE_ID.toUpperCase()]: json.results[DEVICE_ID] } };
  assert.equal(parseLatestMetrics(upper, DEVICE_ID).size, 102);
  assert.throws(() => parseLatestMetrics({ results: {} }, DEVICE_ID), { code: 'bad_response' });
  assert.throws(() => parseLatestMetrics(null, DEVICE_ID), { code: 'bad_response' });
});

test('mode: hot water before heating before cooling, else standby (no demand)', () => {
  assert.equal(modeOf({ DhwMode: 1, ChMode: 1, FcMode: 1 }), 'hot_water');
  assert.equal(modeOf({ DhwMode: 0, ChMode: 1, FcMode: 1 }), 'heating');
  assert.equal(modeOf({ DhwMode: 0, ChMode: 0, FcMode: 1 }), 'cooling');
  assert.equal(modeOf({
    DhwMode: 0, ChMode: 0, FcMode: 0, OffMode: 1,
  }), 'standby');
  assert.equal(modeOf({ ChMode: 1 }), 'heating');
  assert.equal(modeOf({ T_out: 3 }), undefined);
});

test('compressor: running for heating or hot water', () => {
  assert.equal(compressorOf({ ComprCH: 1, ComprDHW: 0 }), true);
  assert.equal(compressorOf({ ComprCH: 0, ComprDHW: 1 }), true);
  assert.equal(compressorOf({ ComprCH: 0, ComprDHW: 0 }), false);
  assert.equal(compressorOf({ ComprDHW: 1 }), true);
  assert.equal(compressorOf({}), undefined);
});

test('missing metrics (another WPU model) leave their capabilities out', () => {
  const r = readMetrics(metricsOf({ T_BoilTop: 48.2, ChMode: 1 }));
  assert.deepEqual(r.values, { 'measure_temperature.tank_top': 48.2, itho_mode: 'heating' });
  assert.ok(r.missing.includes('OT_Room'));
  assert.deepEqual(r.invalid, []);
});

test('garbage is rejected: non-numbers, sentinels, out-of-range values, odd flags', () => {
  const m = parseLatestMetrics({
    results: {
      [DEVICE_ID]: {
        metrics: [
          { name: 'T_out', value: null },
          { name: 'T_BoilTop', value: '51.5' },
          { name: 'T_BoilDwn', value: -327.68 },
          { name: 'OT_Room', value: 'abc' },
          { name: 'OT_Setp', value: 85 },
          { name: 'Domestic_Hot_Water_Consumed', value: Infinity },
          { name: 'DhwMode', value: 2 },
          { name: 'ComprCH', value: 1 },
          { value: 5 },
        ],
      },
    },
  }, DEVICE_ID);
  assert.equal(m.get('T_BoilTop').value, 51.5);
  const r = readMetrics(m);
  assert.deepEqual(r.values, { 'measure_temperature.tank_top': 51.5, itho_compressor: true });
  assert.deepEqual(r.invalid.sort(), ['DhwMode', 'Domestic_Hot_Water_Consumed', 'OT_Room', 'OT_Setp', 'T_BoilDwn', 'T_out']);
});

test('a sensor that is not fitted reads 0: indoor capabilities ignore it, outdoor keeps it', () => {
  const r = readMetrics(metricsOf({
    OT_Room: 0, OT_Setp: 0, T_BoilTop: 0, T_BoilDwn: 0, T_out: 0,
  }));
  assert.deepEqual(r.values, { 'measure_temperature.outdoor': 0 });
  assert.deepEqual(r.invalid.sort(), ['OT_Room', 'OT_Setp', 'T_BoilDwn', 'T_BoilTop']);
});

test('counters: growth and resets are taken, small drops are not', () => {
  assert.equal(acceptCumulative(null, 5), true);
  assert.equal(acceptCumulative(100, 100), true);
  assert.equal(acceptCumulative(100, 101), true);
  assert.equal(acceptCumulative(100, 99), false);
  assert.equal(acceptCumulative(100, 51), false);
  assert.equal(acceptCumulative(100, 40), true);
});

test('meter_power total: previous values fill in, a counter the model lacks is left out', () => {
  const previous = {
    'meter_power.heating': 100, 'meter_power.hot_water': 50, 'meter_power.cooling': 10, 'meter_power.standby': 5,
  };
  // hot water went backwards: keeps 50, and the total uses 50
  let r = readMetrics(metricsOf({
    kWhCH: 101, kWhDHW: 49, kWhCooling: 10, kWhStandby: 5,
  }), previous);
  assert.equal(r.values['meter_power.hot_water'], undefined);
  assert.deepEqual(r.rejected, ['kWhDHW']);
  assert.equal(r.values.meter_power, 166);
  // a model without cooling: three counters, no previous needed
  const threeCounters = metricsOf({ kWhCH: 10, kWhDHW: 20, kWhStandby: 1 });
  r = readMetrics(threeCounters);
  assert.equal(r.values.meter_power, undefined, 'perhaps only this once');
  assert.equal(readMetrics(threeCounters, { missing: r.missing }).values.meter_power, 31);
  // garbage with no previous value: the total is not computed at all
  r = readMetrics(metricsOf({
    kWhCH: 10, kWhDHW: 'x', kWhCooling: 0, kWhStandby: 1,
  }));
  assert.equal(r.values['meter_power.heating'], 10);
  assert.equal(r.values.meter_power, undefined);
  // no counter at all: no total
  assert.equal(readMetrics(metricsOf({ T_out: 3 })).values.meter_power, undefined);
});

test('newest timestamp', () => {
  const m = parseLatestMetrics(json, DEVICE_ID);
  assert.equal(newestTimestamp(m), 1797245946596);
});

test('a flag this heat pump has reported before is missed when it is gone: no guess at the mode, compressor or heater', () => {
  const names = Object.fromEntries([...Object.values(FLAGS), METRICS.flags.heaterCh, METRICS.flags.heaterDhw].map(({ name }) => [name, 0]));
  const running = {
    ...names, [FLAGS.dhw.name]: 1, [FLAGS.compressorDhw.name]: 1, [METRICS.flags.heaterDhw.name]: 1,
  };
  const first = readMetrics(metricsOf(running));
  assert.deepEqual([first.values.itho_mode, first.values.itho_compressor, first.values.itho_backup_heater], ['hot_water', true, true]);
  const { flagsSeen } = first;
  const gap = readMetrics(metricsOf({
    ...running, [FLAGS.dhw.name]: null, [FLAGS.compressorDhw.name]: null, [METRICS.flags.heaterDhw.name]: null,
  }), { flagsSeen });
  for (const id of ['itho_mode', 'itho_compressor', 'itho_backup_heater']) assert.ok(!(id in gap.values), id);
  // a heat pump that never reported cooling is in standby without it
  const { [FLAGS.fc.name]: none, ...withoutCooling } = names;
  assert.equal(readMetrics(metricsOf(withoutCooling)).values.itho_mode, 'standby');
  assert.equal(readMetrics(metricsOf(withoutCooling), { flagsSeen }).values.itho_mode, undefined);
  assert.equal(readMetrics(metricsOf({ ...withoutCooling, [FLAGS.ch.name]: 1 }), { flagsSeen }).values.itho_mode, 'heating', 'heating comes first anyway');
});

test('backup heater hours wait for a counter that is missing now, and a stamp from the future is not the newest', () => {
  const { heaterHours, heaterHoursDhw } = METRICS.values;
  const heater = { heating: { hours: 100 }, hot_water: { hours: 50 } };
  assert.equal(readMetrics(metricsOf({ [heaterHours.name]: 100, [heaterHoursDhw.name]: 50 }), { heater }).values.itho_backup_heater_hours, 150);
  assert.equal(readMetrics(metricsOf({ [heaterHoursDhw.name]: 50 }), { heater }).values.itho_backup_heater_hours, undefined);
  assert.equal(readMetrics(metricsOf({ [heaterHoursDhw.name]: 50 })).values.itho_backup_heater_hours, 50);
  const now = Date.parse('2026-12-14T12:00:00Z');
  const stamped = new Map([['a', { value: 1, timeStamp: now - 1000 }], ['b', { value: 1, timeStamp: now + 86400000 }]]);
  assert.equal(newestTimestamp(stamped, now), now - 1000);
});
