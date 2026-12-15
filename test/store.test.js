'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { versionedStore } = require('../lib/store');
const { harness, memoryStore, reportOf } = require('./helpers');

test('a stored value carries its key\'s version; another stamp, or none, reads as null', () => {
  const raw = memoryStore();
  const store = versionedStore(raw);
  store.set('kwhBaseline', { day: '2026-12-14' });
  assert.deepEqual(raw.get('kwhBaseline'), { v: 1, value: { day: '2026-12-14' } });
  assert.deepEqual(store.get('kwhBaseline'), { day: '2026-12-14' });
  raw.set('kwhBaseline', { v: 0, value: { day: '2026-12-14' } });
  assert.equal(store.get('kwhBaseline'), null);
  raw.set('session', { state: 'unstamped-state' });
  assert.equal(store.get('session'), null);
  store.set('session', null);
  assert.equal(raw.get('session'), null);
});

test('a key without a version is refused', () => {
  const store = versionedStore(memoryStore());
  assert.throws(() => store.get('drift'), /No version for the stored key drift/);
  assert.throws(() => store.set('events', []), /No version/);
});

test('the stored history and fault log carry no version of their own: the store stamp is the version', async () => {
  const h = harness();
  h.client.report = async () => [reportOf(124, [['2026-12-14', 1200]])];
  await h.controller.pollHistory();
  await h.controller.pollFaults();
  assert.equal('v' in h.store.get('kwhHistory'), false);
  assert.equal('v' in h.store.get('faults'), false);
});
