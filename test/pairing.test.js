'use strict';

/*
 * Pairing: the list a user picks heat pumps from, and when the login from
 * the pairing view is stored.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AppCore, pairingList } = require('../lib/core');
const {
  DEVICE_ID, ithoWorld, manualTimers, memoryStore,
} = require('./helpers');

const locale = (lang) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locales', `${lang}.json`), 'utf8'));
const en = locale('en');
const nl = locale('nl');
const DEVICE_2 = '00000000-0000-4000-8000-000000000003';
const DEVICE_3 = '00000000-0000-4000-8000-000000000004';

function makeCore() {
  const clock = Date.parse('2026-12-14T10:00:00Z');
  const world = ithoWorld({ now: () => clock });
  const store = memoryStore();
  const core = new AppCore({
    settings: store, transport: world.transport, timers: manualTimers(), now: () => clock,
  });
  return { core, world, store };
}

const wpu = (deviceIdent, model, serialNumber) => ({ deviceIdent, serialNumber, deviceModel: { name: model, deviceType: { name: 'WPU' } } });

test('pairing names each heat pump "Itho", its type and its model without the model code, numbered on a collision, never by its serial number', async () => {
  const { core, world } = makeCore();
  // as Itho's fake portal answers by default (test/helpers.js): type WPU, model 5G - 00000
  assert.deepEqual(pairingList(await core.login(world.credentials()), { fallbackName: en.device.name }).map((d) => d.name), ['Itho WPU 5G']);
  world.devices = [wpu(DEVICE_ID, '5G - 00000', 'SN-TEST-1'), wpu(DEVICE_2, '5G - 00001', 'SN-TEST-2'), wpu(DEVICE_3, ' 6G  -  00002 ', 'SN-TEST-3')];
  const found = await core.login(world.credentials());
  const list = pairingList(found, { fallbackName: en.device.name });
  assert.deepEqual(list.map((d) => d.name), ['Itho WPU 5G (1)', 'Itho WPU 5G (2)', 'Itho WPU 6G']);
  assert.deepEqual(list.map((d) => d.data.id), [DEVICE_ID, DEVICE_2, DEVICE_3]);
  assert.doesNotMatch(JSON.stringify(list), /SN-TEST/);
  // a heat pump already added is left out
  assert.deepEqual(pairingList([{ deviceIdent: DEVICE_ID, type: 'WPU', model: '5G - 00000' }, { deviceIdent: DEVICE_2, type: 'WPU', model: '6G - 00002' }], {
    added: [DEVICE_ID.toUpperCase()], fallbackName: en.device.name,
  }), [{ name: 'Itho WPU 6G', data: { id: DEVICE_2 } }]);
  core.stop();
});

test('a pairing name: the whole model without a code, no empty type, no second Itho or type; without a model it is Itho heat pump, numbered when two have none', () => {
  const names = (pumps, lang = en) => pairingList(pumps.map(([type, model], i) => ({ deviceIdent: `id-${i}`, type, model })), { fallbackName: lang.device.name })
    .map((d) => d.name);
  assert.deepEqual(names([['WPU', '5G - 12345']]), ['Itho WPU 5G']);
  assert.deepEqual(names([['WPU', '5G']]), ['Itho WPU 5G'], 'no model code: the whole model');
  assert.deepEqual(names([['', '5G - 12345']]), ['Itho 5G'], 'no type: left out');
  assert.deepEqual(names([['WPU', 'Itho WPU 65i']]), ['Itho WPU 65i'], 'no second Itho');
  assert.deepEqual(names([['WPU', 'ITHO Daalderop 65i - 1']]), ['ITHO Daalderop 65i']);
  assert.deepEqual(names([['WPU', 'WPU 5G - 1']]), ['Itho WPU 5G'], 'no second type');
  assert.deepEqual(names([['WPU', '5G - 1'], ['WPU', 'Itho WPU 5G']]), ['Itho WPU 5G (1)', 'Itho WPU 5G (2)'], 'the same name after building it is a collision');
  assert.deepEqual(names([['WPU', '']]), ['Itho heat pump']);
  assert.deepEqual(names([['WPU', '']], nl), ['Itho warmtepomp']);
  assert.deepEqual(names([['WPU', ''], ['', '']]), ['Itho heat pump (1)', 'Itho heat pump (2)']);
});

test('a login from pairing is stored only once a heat pump is added with it; a pairing left halfway stores nothing', async () => {
  const { core, world, store } = makeCore();
  const found = await core.login({ ...world.credentials(), pairing: true });
  assert.equal(found.length, 1);
  assert.equal(store.value('credentials'), null, 'nothing stored while the user still picks a heat pump');
  assert.equal(store.value('session'), null);
  assert.equal(core.adopt('00000000-0000-4000-8000-0000000000ff'), false, 'another heat pump does not take it');
  assert.equal(store.value('credentials'), null);
  assert.equal(core.adopt(DEVICE_ID.toUpperCase()), true);
  assert.equal(store.value('credentials').email, world.email);
  assert.ok(store.value('session'));
  assert.equal(core.adopt(DEVICE_ID), false, 'adopted once');
  core.stop();
});
