'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseFaultCode, parseFaults, isEpisodeStart, seedSeen, detectNewFaults, latestFault,
} = require('../lib/faults');
const { formatDay } = require('../lib/time');
const {
  TZ, fixture, harness, metricsJson,
} = require('./helpers');

const faults = parseFaults(fixture('errornotifications.json'), TZ);
const byCode = (code) => faults.find((f) => f.code === code);

/** Episode starts over the whole history, as if nothing had been seen. */
function episodeStarts(fault, quietDays) {
  return fault.days.filter((_, i) => isEpisodeStart(fault.days, i, quietDays));
}

test('fault code is the number before " - "', () => {
  assert.equal(parseFaultCode('36 - OpenTherm communicatie fout'), 36);
  assert.equal(parseFaultCode('1 - Buitentemperatuur sensor defect'), 1);
  assert.equal(parseFaultCode('Onbekend'), null);
});

test('fixture: four faults, days as local dates, sorted and de-duplicated', () => {
  assert.deepEqual(faults.map((f) => f.code), [1, 16, 20, 36]);
  // 22:00Z / 23:00Z stamps are local midnight: the local date is the next UTC day.
  assert.deepEqual(byCode(36).days, [
    '2024-04-09', '2025-01-21', '2025-05-06', '2025-09-02', '2025-09-08', '2025-10-28', '2026-07-14',
  ]);
  assert.deepEqual(byCode(20).days, [
    '2023-11-06', '2023-11-07', '2023-11-08', '2023-11-09', '2023-11-10', '2023-11-11', '2026-02-17',
  ]);
  // code 1 lists 2026-08-05T22:00:00Z twice: 20 stamps, 19 days
  assert.equal(fixture('errornotifications.json')[2].timeStamps.length, 20);
  assert.equal(byCode(1).days.length, 19);
  assert.equal(new Set(byCode(1).days).size, 19);
  assert.equal(byCode(16).description, '16 - Sensoren en/of in en uitgangen in handbedrijf');
});

test('fixture: quiet-days rule (14 days) picks episode starts only', () => {
  assert.deepEqual(episodeStarts(byCode(20), 14), ['2023-11-06', '2026-02-17']);
  assert.deepEqual(episodeStarts(byCode(1), 14), ['2025-08-12', '2026-08-03']);
  // 2025-09-08 is 6 days after 2025-09-02: inside the quiet period, no new episode
  assert.deepEqual(episodeStarts(byCode(36), 14), [
    '2024-04-09', '2025-01-21', '2025-05-06', '2025-09-02', '2025-10-28', '2026-07-14',
  ]);
});

test('seeding from the whole history fires nothing afterwards', () => {
  const seen = seedSeen(faults, '2026-12-14');
  assert.deepEqual(seen.codes, {
    1: '2026-08-19', 16: '2026-02-17', 20: '2026-02-17', 36: '2026-07-14',
  });
  const { events } = detectNewFaults(faults, seen, 14);
  assert.deepEqual(events, []);
});

test('fixture: code 20 on 2026-02-17 fires after its 2023 run; code 36 on 2025-09-08 does not', () => {
  // The app had seen everything up to 2025-09-02 / 2026-02-01.
  const seen = { v: 1, floor: '2026-02-01', codes: { 20: '2023-11-11', 36: '2025-09-02' } };
  const { events } = detectNewFaults(faults.filter((f) => f.code === 20 || f.code === 36), seen, 14);
  const keys = events.map((e) => `${e.code}@${e.date}`);
  assert.ok(keys.includes('20@2026-02-17'));
  assert.ok(!keys.includes('36@2025-09-08'));
  assert.deepEqual(keys, ['36@2025-10-28', '20@2026-02-17', '36@2026-07-14']);
  const e = events.find((x) => x.code === 20);
  assert.equal(e.description, '20 - CV waterdruk laag');
});

function oneFault(days) {
  return [{
    key: '36', code: 36, description: '36 - OpenTherm communicatie fout', days,
  }];
}

test('quiet days: a code reappearing after 14 quiet days fires (previous log on D-15)', () => {
  const seen = { v: 1, floor: '2026-11-01', codes: { 36: '2026-11-15' } };
  const { events, seen: next } = detectNewFaults(oneFault(['2026-11-15', '2026-11-30']), seen, 14);
  assert.deepEqual(events.map((x) => x.date), ['2026-11-30']);
  assert.equal(next.codes['36'], '2026-11-30');
});

test('quiet days: a code reappearing inside 14 days does not fire (previous log on D-14)', () => {
  const seen = { v: 1, floor: '2026-11-01', codes: { 36: '2026-11-16' } };
  const { events, seen: next } = detectNewFaults(oneFault(['2026-11-16', '2026-11-30']), seen, 14);
  assert.deepEqual(events, []);
  assert.equal(next.codes['36'], '2026-11-30');
});

test('quiet days: a multi-day episode fires once, on its first new day', () => {
  const seen = { v: 1, floor: '2026-11-01', codes: { 36: '2026-10-01' } };
  const { events } = detectNewFaults(oneFault(['2026-10-01', '2026-11-20', '2026-11-21', '2026-11-22']), seen, 14);
  assert.deepEqual(events.map((x) => x.date), ['2026-11-20']);
  // the next day of the same episode is not newer-and-quiet
  const again = detectNewFaults(oneFault(['2026-10-01', '2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23']),
    { v: 1, floor: '2026-11-01', codes: { 36: '2026-11-22' } }, 14);
  assert.deepEqual(again.events, []);
});

test('only days newer than already seen fire; a seen day never fires twice', () => {
  const seen = { v: 1, floor: '2026-11-01', codes: { 36: '2026-11-30' } };
  assert.deepEqual(detectNewFaults(oneFault(['2026-11-30']), seen, 14).events, []);
});

test('a code never seen before fires for days after the seeding floor only', () => {
  const seen = seedSeen([], '2026-12-14');
  assert.equal(seen.floor, '2026-12-12');
  const recent = [{
    key: '5', code: 5, description: '5 - Test', days: ['2026-12-01', '2026-12-14'],
  }];
  assert.deepEqual(detectNewFaults(recent, seen, 14).events.map((e) => e.date), []);
  const fresh = [{
    key: '5', code: 5, description: '5 - Test', days: ['2026-12-13'],
  }];
  assert.deepEqual(detectNewFaults(fresh, seen, 14).events.map((e) => e.date), ['2026-12-13']);
});

test('latest fault', () => {
  assert.deepEqual(latestFault(faults), { description: '1 - Buitentemperatuur sensor defect', code: 1, date: '2026-08-19' });
  assert.equal(latestFault([]), null);
});

test('non-list input throws', () => {
  assert.throws(() => parseFaults({ message: 'nope' }, TZ), { code: 'bad_response' });
});

test('the fault_logged date token is the same localized date as the last-fault capability', async () => {
  const h = harness();
  h.adapter.language = () => 'nl';
  await h.controller.pollFaults(); // seeds: the faults already logged never fire
  h.setNow(h.now() + 24 * 60 * 60 * 1000);
  const today = new Date(h.now()).toISOString().slice(0, 10);
  h.client.faults = [...structuredClone(h.client.faults), { code: null, description: '41 - Testmelding', timeStamps: [`${today}T08:00:00Z`] }];
  await h.controller.pollFaults();
  const fired = h.triggers.filter((t) => t.card === 'fault_logged');
  assert.equal(fired.length, 1, JSON.stringify(h.triggers));
  assert.equal(fired[0].tokens.date, formatDay(today, 'nl'));
  assert.match(String(h.caps.get('itho_last_fault')), new RegExp(`${formatDay(today, 'nl')}$`));
});

test('the fault alarm and last fault follow Itho\'s fault log only, whatever the fault flags in the live values say', async () => {
  const h = harness();
  await h.poll(); // the saved answer has FaultFlags_1 = 16
  await h.controller.pollFaults();
  assert.equal(h.caps.get('alarm_generic'), false, 'the log has no fault from today or yesterday');
  assert.doesNotMatch(String(h.caps.get('itho_last_fault')), /active/);
  h.client.metrics = metricsJson({ FaultFlags_1: 0 });
  await h.poll();
  h.client.metrics = metricsJson();
  await h.poll();
  assert.deepEqual(h.cards().filter((c) => /^fault_/.test(c)), []);
  assert.equal(h.caps.get('alarm_generic'), false);
});

test('the last fault is at most 200 characters, with its day kept', async () => {
  const h = harness();
  await h.controller.pollFaults();
  const today = new Date(h.now()).toISOString().slice(0, 10);
  h.client.faults = [{ code: null, description: `42 - ${'lange omschrijving '.repeat(20)}`, timeStamps: [`${today}T08:00:00Z`] }];
  await h.controller.pollFaults();
  const text = String(h.caps.get('itho_last_fault'));
  assert.ok(text.length <= 200, `${text.length} characters`);
  assert.match(text, /^42 - lange omschrijving/);
  assert.ok(text.endsWith(`, ${formatDay(today, 'en')}`), text);
});

test('a log in another format changes nothing: the alarm and the last fault stay, and no old fault fires', async () => {
  const h = harness();
  await h.controller.pollFaults();
  const shown = [h.caps.get('alarm_generic'), h.caps.get('itho_last_fault')];
  const good = h.client.faults;
  for (const [name, change] of Object.entries({
    'days under another name': ({ timeStamps, ...rest }) => ({ ...rest, days: timeStamps }),
    'the code at the end': (e) => ({ ...e, description: e.description.replace(/^(\d+) - (.*)$/, '$2 ($1)') }),
    'days that are no dates': (e) => ({ ...e, timeStamps: e.timeStamps.map(() => 'gisteren') }),
  })) {
    h.client.faults = structuredClone(good).map(change);
    await h.controller.pollFaults();
    assert.deepEqual([h.caps.get('alarm_generic'), h.caps.get('itho_last_fault')], shown, name);
    assert.match(String(h.status.warning), /warnings\.changed/, name);
  }
  h.client.faults = good;
  await h.controller.pollFaults();
  assert.deepEqual(h.cards(), []);
  assert.doesNotMatch(String(h.status.warning), /warnings\.changed/);
});

test('one odd entry among good ones is still a fault to tell', async () => {
  const h = harness();
  await h.controller.pollFaults();
  h.client.faults = [...h.client.faults, { code: null, description: 'Onbekende storing', timeStamps: ['2026-12-14T08:00:00Z'] }];
  await h.controller.pollFaults();
  assert.deepEqual(h.cards(), ['fault_logged']);
});

test('another time zone moves a fault by a day, which is no new fault; and a code never seen has no old days to tell', () => {
  const seen = { floor: '2026-02-01', codes: { 36: '2026-02-03' } };
  assert.deepEqual(detectNewFaults(oneFault(['2026-02-04']), seen, 14, '2026-12-14').events, []);
  assert.equal(detectNewFaults(oneFault(['2026-02-05']), seen, 14, '2026-12-14').events.length, 1);
  const { seen: next } = detectNewFaults([], seen, 14, '2026-12-14');
  assert.equal(next.floor, '2026-12-12');
  assert.equal(detectNewFaults([], next, 14, '2026-12-10').seen.floor, '2026-12-12', 'a clock set back does not lower it');
  // logged yesterday, but told today
  assert.equal(detectNewFaults([{ ...oneFault(['2026-12-13'])[0], key: '5' }], next, 14, '2026-12-14').events.length, 1);
});

test('an empty log after faults leaves the last fault, and the alarm goes by the days already known', async () => {
  const h = harness({ now: Date.parse('2026-08-19T10:00:00Z') });
  await h.controller.pollFaults();
  const last = h.caps.get('itho_last_fault');
  assert.equal(h.caps.get('alarm_generic'), true);
  h.client.faults = [];
  await h.controller.pollFaults();
  assert.deepEqual([h.caps.get('alarm_generic'), h.caps.get('itho_last_fault')], [true, last]);
  h.setNow(h.now() + 3 * 86400000);
  await h.controller.pollFaults();
  assert.deepEqual([h.caps.get('alarm_generic'), h.caps.get('itho_last_fault')], [false, last]);
});

test('a fault Homey could not store is told at the next check, once', async () => {
  const h = harness();
  await h.controller.pollFaults();
  h.client.faults = [...h.client.faults, { code: null, description: '99 - Nieuw', timeStamps: ['2026-12-12T23:00:00Z', '2026-12-13T23:00:00Z'] }];
  const { setStoreValue } = h.adapter;
  h.adapter.setStoreValue = async () => {
    throw new Error('no space left');
  };
  await assert.rejects(h.controller.pollFaults());
  assert.deepEqual(h.cards(), []);
  assert.ok(h.logs.some((line) => /Could not store the fault log/.test(line)));
  h.adapter.setStoreValue = setStoreValue;
  await h.controller.pollFaults();
  await h.controller.pollFaults();
  assert.deepEqual(h.cards(), ['fault_logged']);
});
