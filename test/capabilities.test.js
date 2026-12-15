'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CAPABILITIES, COUNTER_CAPABILITIES } = require('../lib/capabilities');

const ROOT = path.join(__dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const driver = readJson('drivers/wpu/driver.compose.json');
const CUSTOM_DIR = '.homeycompose/capabilities';
const customFiles = fs.readdirSync(path.join(ROOT, CUSTOM_DIR)).map((f) => f.replace(/\.json$/, ''));

test('the driver manifest lists exactly lib/capabilities.js, in order', () => {
  assert.deepEqual(driver.capabilities, [...CAPABILITIES]);
  for (const c of COUNTER_CAPABILITIES) assert.ok(CAPABILITIES.includes(c), c);
});

test('standard capabilities where one fits; every custom one is defined, read-only and used', () => {
  const custom = CAPABILITIES.filter((c) => c.startsWith('itho_'));
  assert.deepEqual(custom.sort(), [...customFiles].sort());
  for (const id of custom) {
    const def = readJson(`${CUSTOM_DIR}/${id}.json`);
    assert.equal(def.setable, false, `${id} must be read-only`);
    assert.equal(def.getable, true, id);
  }
  assert.equal(readJson(`${CUSTOM_DIR}/itho_compressor.json`).uiState, true);
  for (const id of ['measure_temperature.room', 'meter_power', 'alarm_generic']) assert.ok(CAPABILITIES.includes(id), id);
  // seen live: a main measure_temperature would set the temperature of the heat pump's zone
  assert.equal(CAPABILITIES.includes('measure_temperature'), false);
  assert.equal(driver.capabilities.includes('measure_temperature'), false);
  assert.equal('measure_temperature' in driver.capabilitiesOptions, false);
  // never a control capability: the app does not write to the heat pump
  for (const id of ['target_temperature', 'thermostat_mode', 'onoff']) assert.ok(!CAPABILITIES.some((c) => c.split('.')[0] === id), id);
});

test('every sub-capability has a title, and options only name listed capabilities', () => {
  for (const id of Object.keys(driver.capabilitiesOptions)) assert.ok(CAPABILITIES.includes(id), id);
  for (const id of CAPABILITIES.filter((c) => c.includes('.'))) {
    const title = driver.capabilitiesOptions[id] && driver.capabilitiesOptions[id].title;
    assert.ok(title && title.en && title.nl, `${id} needs an en and nl title`);
  }
});

test('Homey Energy: excluded by default (most homes meter the pump elsewhere)', () => {
  assert.deepEqual(driver.energy, { excludedByDefault: true });
});
