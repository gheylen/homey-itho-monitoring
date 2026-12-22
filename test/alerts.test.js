'use strict';

/*
 * The alerts that keep state: heating water pressure and the electric backup
 * heater. Measured values come from saved live answers (test/fixtures).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkPressureLow } = require('../lib/alerts');
const { readMetrics } = require('../lib/metrics');
const {
  DEVICE_ID, harness, metricsJson,
} = require('./helpers');

const ROOT = path.join(__dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const en = readJson('locales/en.json');
/** The app's English strings, so the tests see the texts as a user would. */
const t = (key) => key.split('.').reduce((node, k) => (node ? node[k] : undefined), en) || key;

function metricsOf(pairs) {
  return new Map(Object.entries(pairs).map(([name, value]) => [name, { value, timeStamp: 0 }]));
}

/** The saved answer without some metrics, as from a model that does not report them. */
function without(json, names) {
  const entry = json.results[DEVICE_ID];
  entry.metrics = entry.metrics.filter((m) => !names.includes(m.name));
  return json;
}

const cards = (h, ...ids) => h.triggers.filter((x) => ids.includes(x.card));
const english = (h) => {
  h.adapter.t = t;
  return h;
};

test('water pressure comes from P_Sens in bar; values outside 0–4 bar are ignored, and 0 until the sensor showed another value', () => {
  assert.equal(readMetrics(metricsOf({ P_Sens: 1.3 })).values.itho_water_pressure, 1.3);
  assert.equal(readMetrics(metricsOf({ P_Sens: 0.05 })).values.itho_water_pressure, 0.05);
  for (const value of [0, 4.2, -1]) {
    const r = readMetrics(metricsOf({ P_Sens: value }));
    assert.equal(r.values.itho_water_pressure, undefined, String(value));
    assert.ok(r.invalid.includes('P_Sens'), String(value));
  }
  assert.equal(readMetrics(metricsOf({ P_Sens: 0 }), { itho_water_pressure: 1.3 }).values.itho_water_pressure, 0);
  assert.ok(readMetrics(metricsOf({})).missing.includes('P_Sens'));
});

test('the low-pressure trigger fires once per drop and re-arms only above the limit + 0.2 bar', async () => {
  const h = harness();
  for (const pressure of [1.3, 0.9, 0.8, 1.1, 1.2, 0.9, 1.3, 0.95]) {
    h.client.metrics = metricsJson({ P_Sens: pressure });
    await h.poll();
  }
  assert.deepEqual(cards(h, 'water_pressure_low'), [
    { card: 'water_pressure_low', tokens: { pressure: 0.9 }, state: {} },
    { card: 'water_pressure_low', tokens: { pressure: 0.95 }, state: {} },
  ]);
  assert.equal(h.logs.filter((l) => /^Water pressure .* bar is below the limit of 1 bar$/.test(l)).length, 2);
});

test('another limit starts afresh: lowered it warns again below it, raised it does not repeat what was told', () => {
  const run = (steps) => {
    let state = null;
    return steps.filter(([pressure, limit]) => {
      const check = checkPressureLow({ pressure, limit, state });
      state = check.state;
      return check.fire;
    }).map(([pressure]) => pressure);
  };
  assert.deepEqual(run([[1.1, 1.5], [1.1, 1], [0.6, 1], [0.3, 1]]), [1.1, 0.6]);
  assert.deepEqual(run([[0.9, 1], [0.9, 1.5], [1.4, 1.5], [1.5, 1.5], [1.4, 1.5]]), [0.9, 1.4]);
  assert.deepEqual(checkPressureLow({ pressure: 0.9, limit: 1, state: { armed: false } }), { fire: false, state: { armed: false, limit: 1 } }, 'from version 1.0.2');
});

test('the re-arm state survives a restart', async () => {
  const h = harness();
  h.client.metrics = metricsJson({ P_Sens: 0.9 });
  await h.poll();
  assert.equal(cards(h, 'water_pressure_low').length, 1);
  assert.deepEqual(h.store.get('pressureLow'), { armed: false, limit: 1 });
  const restarted = harness({ from: h });
  restarted.client.metrics = metricsJson({ P_Sens: 0.8 });
  await restarted.poll();
  assert.deepEqual(cards(restarted, 'water_pressure_low'), []);
  restarted.client.metrics = metricsJson({ P_Sens: 1.3 });
  await restarted.poll();
  const again = harness({ from: restarted });
  again.client.metrics = metricsJson({ P_Sens: 0.9 });
  await again.poll();
  assert.equal(cards(again, 'water_pressure_low').length, 1);
});

test('the limit is a heat pump setting: 1.0 bar by default, kept within 0.5–2.0 bar', async () => {
  assert.equal(harness().controller.settings().water_pressure_low, 1);
  assert.equal(harness({ settings: { water_pressure_low: 0.2 } }).controller.settings().water_pressure_low, 0.5);
  assert.equal(harness({ settings: { water_pressure_low: 3 } }).controller.settings().water_pressure_low, 2);
  const setting = readJson('drivers/wpu/driver.settings.compose.json').flatMap((g) => g.children).find((s) => s.id === 'water_pressure_low');
  assert.deepEqual([setting.value, setting.min, setting.max, setting.units.en], [1, 0.5, 2, 'bar']);
  const h = harness({ settings: { water_pressure_low: 1.5 } });
  await h.poll(); // 1.4 bar in the saved answer
  assert.deepEqual(cards(h, 'water_pressure_low').map((x) => x.tokens), [{ pressure: 1.4 }]);
});

test('the backup heater is on while either flag is 1; its hours are the sum of both counters', async () => {
  const on = (pairs) => readMetrics(metricsOf(pairs)).values.itho_backup_heater;
  assert.equal(on({ ElemCH: 1, ElemDHW: 0 }), true);
  assert.equal(on({ ElemCH: 0, ElemDHW: 1 }), true);
  assert.equal(on({ ElemCH: 0, ElemDHW: 0 }), false);
  assert.equal(on({}), undefined);
  const odd = readMetrics(metricsOf({ ElemCH: 2, ElemDHW: 0 }));
  assert.equal(odd.values.itho_backup_heater, false);
  assert.ok(odd.invalid.includes('ElemCH'));
  const hours = (pairs) => readMetrics(metricsOf(pairs)).values.itho_backup_heater_hours;
  assert.equal(hours({ Electrical_Element_Hours: 3, DHW_Electrical_Element_Hours: 4 }), 7);
  assert.equal(hours({ Electrical_Element_Hours: 3 }), 3);
  assert.equal(hours({ Electrical_Element_Hours: 3, DHW_Electrical_Element_Hours: -1 }), undefined);
  const h = harness();
  await h.poll();
  assert.equal(h.caps.get('itho_backup_heater'), false);
  assert.equal(h.caps.get('itho_backup_heater_hours'), 0);
  assert.equal(readJson('.homeycompose/capabilities/itho_backup_heater.json').uiState, false);
});

test('a start fires "backup heater started" with its circuit; the first reading never fires', async () => {
  const h = english(harness());
  h.client.metrics = metricsJson({ ElemDHW: 1, DHW_Electrical_Element_Starts: 1 });
  await h.poll();
  assert.equal(h.caps.get('itho_backup_heater'), true);
  h.client.metrics = metricsJson({ ElemDHW: 0, DHW_Electrical_Element_Starts: 1 });
  await h.poll();
  assert.deepEqual(cards(h, 'backup_heater_started'), []);
  h.client.metrics = metricsJson({ ElemCH: 1, Electrical_Element_Starts: 1, DHW_Electrical_Element_Starts: 1 });
  await h.poll();
  assert.deepEqual(cards(h, 'backup_heater_started'), [
    { card: 'backup_heater_started', tokens: { circuit: 'Heating' }, state: { circuit: 'heating' } },
  ]);
  assert.ok(h.logs.includes('Backup heater started for heating'));
});

test('a run shorter than a poll is caught by the starts counter', async () => {
  const h = english(harness());
  await h.poll(); // flags 0, counters 0
  h.client.metrics = metricsJson({ DHW_Electrical_Element_Starts: 1 });
  await h.poll();
  assert.deepEqual(cards(h, 'backup_heater_started'), [
    { card: 'backup_heater_started', tokens: { circuit: 'Hot water' }, state: { circuit: 'hot_water' } },
  ]);
  await h.poll();
  assert.equal(cards(h, 'backup_heater_started').length, 1);
});

test('with the starts counter reported only its rises fire; the on flag counts only on a heat pump without it', async () => {
  const h = harness();
  await h.poll(); // flags 0, counters 0
  for (const [flag, starts] of [[1, 0], [0, 0], [0, 1], [0, 2]]) {
    h.client.metrics = metricsJson({ ElemCH: flag, Electrical_Element_Starts: starts });
    await h.poll();
  }
  assert.equal(cards(h, 'backup_heater_started').length, 2);
  const names = ['Electrical_Element_Starts', 'DHW_Electrical_Element_Starts'];
  const bare = harness();
  bare.client.metrics = without(metricsJson(), names);
  await bare.poll();
  bare.client.metrics = without(metricsJson({ ElemCH: 1 }), names);
  await bare.poll();
  assert.deepEqual(cards(bare, 'backup_heater_started').map((x) => x.state), [{ circuit: 'heating' }]);
});

test('a start while the app restarts is still caught (the counters are stored)', async () => {
  const h = harness();
  await h.poll();
  const restarted = harness({ from: h });
  restarted.client.metrics = metricsJson({ Electrical_Element_Starts: 1 });
  await restarted.poll();
  assert.deepEqual(cards(restarted, 'backup_heater_started').map((x) => x.state), [{ circuit: 'heating' }]);
});

test('a counter reset is not a run, and the hours follow the reset once the counters climb again', async () => {
  const h = harness();
  h.client.metrics = metricsJson({ Electrical_Element_Starts: 12, Electrical_Element_Hours: 40, DHW_Electrical_Element_Hours: 5 });
  await h.poll();
  assert.equal(h.caps.get('itho_backup_heater_hours'), 45);
  // Itho's hour counters restarted from 0 once (19 March 2026); a reading of exactly 0 counts as missing
  h.client.metrics = metricsJson({ Electrical_Element_Starts: 0, Electrical_Element_Hours: 0, DHW_Electrical_Element_Hours: 0 });
  await h.poll();
  assert.equal(h.caps.get('itho_backup_heater_hours'), 45);
  h.client.metrics = metricsJson({ Electrical_Element_Starts: 1, Electrical_Element_Hours: 1, DHW_Electrical_Element_Hours: 1 });
  await h.poll();
  assert.deepEqual(cards(h, 'backup_heater_started'), []);
  assert.equal(h.caps.get('itho_backup_heater_hours'), 2);
  h.client.metrics = metricsJson({ Electrical_Element_Starts: 2, Electrical_Element_Hours: 1, DHW_Electrical_Element_Hours: 1 });
  await h.poll();
  assert.equal(cards(h, 'backup_heater_started').length, 1);
});

const flowTokens = (id) => readJson('drivers/wpu/driver.flow.compose.json').triggers.find((c) => c.id === id).tokens.map((x) => [x.name, x.type]);

test('the low-pressure trigger card carries the pressure', () => {
  assert.deepEqual(flowTokens('water_pressure_low'), [['pressure', 'number']]);
});

test('the backup-heater trigger card carries the circuit', () => {
  assert.deepEqual(flowTokens('backup_heater_started'), [['circuit', 'string']]);
});

test('water pressure 0 bar is a real reading once the sensor is known: shown, and the low-pressure alert fires', async () => {
  const h = harness();
  await h.poll();
  assert.equal(h.caps.get('itho_water_pressure'), 1.4);
  h.client.metrics = metricsJson({ P_Sens: 0 });
  await h.poll();
  assert.equal(h.caps.get('itho_water_pressure'), 0);
  assert.deepEqual(h.triggers.filter((t) => t.card === 'water_pressure_low').map((t) => t.tokens), [{ pressure: 0 }]);

  // a heat pump without the sensor reports 0 from the start: it stays empty and never alerts
  const g = harness();
  g.client.metrics = metricsJson({ P_Sens: 0 });
  await g.poll();
  await g.poll();
  assert.equal(g.caps.get('itho_water_pressure'), null);
  assert.deepEqual(g.triggers.filter((t) => t.card === 'water_pressure_low'), []);
});

test('the first low reading after a start fires the low-pressure alert', async () => {
  const h = harness();
  h.client.metrics = metricsJson({ P_Sens: 0.9 });
  await h.poll();
  assert.deepEqual(cards(h, 'water_pressure_low').map((x) => x.tokens), [{ pressure: 0.9 }]);
});
