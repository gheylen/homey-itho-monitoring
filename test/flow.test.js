'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CAPABILITIES } = require('../lib/capabilities');
const { TEMPERATURE_SENSORS, compareTemperature, modeIs } = require('../lib/flow');

const flow = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'drivers/wpu/driver.flow.compose.json'), 'utf8'));
const card = (kind, id) => flow[kind].find((c) => c.id === id);
const dropdown = (c, name) => c.args.find((a) => a.name === name).values.map((v) => v.id);

test('the temperature cards offer exactly the temperature sub-capabilities', () => {
  const ids = Object.keys(TEMPERATURE_SENSORS);
  assert.deepEqual(dropdown(card('triggers', 'temperature_changed'), 'sensor'), ids);
  assert.deepEqual(dropdown(card('conditions', 'temperature_is'), 'sensor'), ids);
  for (const capability of Object.values(TEMPERATURE_SENSORS)) assert.ok(CAPABILITIES.includes(capability), capability);
  assert.deepEqual(CAPABILITIES.filter((c) => c.startsWith('measure_temperature')).sort(), Object.values(TEMPERATURE_SENSORS).sort());
});

test('the generic condition replaces tank_top_below; the crossing trigger stays (it fires once per drop)', () => {
  assert.equal(card('conditions', 'tank_top_below'), undefined);
  assert.ok(card('triggers', 'tank_top_below'));
  assert.ok(card('triggers', 'hot_water_low') && card('triggers', 'fault_logged'));
});

test('temperature condition: below or above the limit, false while unknown', () => {
  assert.equal(compareTemperature(44.5, 'below', 45), true);
  assert.equal(compareTemperature(45, 'below', 45), false);
  assert.equal(compareTemperature(45.5, 'above', 45), true);
  assert.equal(compareTemperature(45, 'above', 45), false);
  assert.equal(compareTemperature(null, 'below', 45), false);
  assert.equal(compareTemperature(20, 'below', 'x'), false);
});

test('mode_is offers standby', () => {
  assert.deepEqual(dropdown(card('conditions', 'mode_is'), 'mode'), ['heating', 'hot_water', 'cooling', 'standby']);
  assert.equal(modeIs('standby', 'standby'), true);
  assert.equal(modeIs('heating', 'standby'), false);
});
