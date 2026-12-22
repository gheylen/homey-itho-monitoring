'use strict';

/*
 * scripts/probe.js runs against the real portal on a PC, never in these
 * tests: here it runs against the fake Itho. It must refuse every request
 * outside the read-only list, write nothing personal, and show a change.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseConfig } = require('../lib/config');
const {
  anonymise, askHidden, compareSnapshot, guardTransport, refusal, runProbe, writeSnapshot,
} = require('../scripts/probe');
const {
  CONFIG_URL, DEVICE_ID, fixture, ithoWorld, portalConfig,
} = require('./helpers');

const config = parseConfig(JSON.stringify(portalConfig()));
const api = `${config.monitoringBaseUrl}api/`;
const NOW = Date.parse('2026-12-14T09:00:00Z');

test('probe guard: only the read-only list passes, with its methods', () => {
  assert.equal(refusal({ method: 'GET', url: CONFIG_URL }, null), null, 'config.php comes first');
  const allowed = [
    ['GET', CONFIG_URL],
    ['GET', `${config.authEndpoint}/sso/initiate?redirect=x`],
    ['GET', 'https://climateforlifeportal.b2clogin.com/t.onmicrosoft.com/oauth2/v2.0/authorize?p=x'],
    ['POST', 'https://climateforlifeportal.b2clogin.com/t.onmicrosoft.com/B2C_1_SignUpandSignIn/SelfAsserted?tx=1&p=2'],
    ['GET', 'https://climateforlifeportal.b2clogin.com/t.onmicrosoft.com/B2C_1_SignUpandSignIn/api/CombinedSigninAndSignup/confirmed?x=1'],
    ['POST', 'https://services.climateforlife.nl/sso/callback'],
    ['GET', `${config.authEndpoint}/sso/return?ticket=1`],
    ['GET', `${config.monPortalBaseUrl}user/address?state=s`],
    ['GET', `${config.graphqlAuthenticationUrl}?state=s`],
    ['POST', config.graphqlEndpoint, JSON.stringify({ query: '{ allAddress { results { id } } }' })],
    ['POST', `${api}v2/realtimemetrics/latestmetrics?state=s`],
    ['GET', `${api}v2/devices/${DEVICE_ID}/errornotifications/?start=0&take=1&logTypeId=2&state=s`],
    ['GET', `${api}v2/devices/${DEVICE_ID}/report/?start=0&take=1440&logTypeId=3&state=s`],
  ];
  for (const [method, url, body] of allowed) assert.equal(refusal({ method, url, body }, config), null, `${method} ${url}`);
  // write and live-stream endpoints, built from parts so no source file holds them
  const write = ['device', 'write-setting'].join('/');
  const stream = ['realtimemetrics', 'negotiate'].join('/');
  const refused = [
    ['GET', `${config.authEndpoint}/sso/initiate`, null, 'before config.php'],
    ['POST', `${api}v2/${write}?state=s`],
    ['POST', `${api}v2/${stream}?state=s`],
    ['GET', `${api}v2/realtimemetrics/latestmetrics?state=s`, config, 'latestmetrics is a POST'],
    ['POST', `${api}v2/devices/${DEVICE_ID}/report/?start=0`],
    ['GET', `${api}v2/devices/${DEVICE_ID}/settings/`],
    ['POST', config.graphqlEndpoint, config, 'a mutation', JSON.stringify({ query: 'mutation { deleteAddress(id: 1) { id } }' })],
    ['GET', 'https://monitoring.climateforlife.nl/'],
    ['GET', 'http://monitoring.climateforlife.nl/config.php'],
    ['POST', 'https://example.org/sso/callback'],
  ];
  for (const [method, url, cfg = config, why = '', body] of refused) {
    assert.notEqual(refusal({ method, url, body }, cfg), null, `${method} ${url} ${why}`);
  }
});

test('probe guard: a refused request never reaches the network', async () => {
  const sent = [];
  const guarded = guardTransport(async (req) => {
    sent.push(req);
    return { status: 200, body: '{}' };
  }, { getConfig: () => config });
  await assert.rejects(
    guarded({ method: 'POST', url: `${api}v2/${['device', 'write-setting'].join('/')}?state=secret-state` }),
    (err) => /^probe: refused POST .*: not on the read-only list$/.test(err.message) && !err.message.includes('secret-state'),
  );
  assert.deepEqual(sent, []);
  await guarded({ method: 'GET', url: CONFIG_URL });
  assert.equal(sent.length, 1);
});

/** The fake Itho with a random device id, serial and e-mail address, so the snapshot cannot pass by holding the test's own placeholders. */
function randomWorld() {
  const hex = crypto.randomBytes(16).toString('hex');
  const deviceId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const world = ithoWorld({ now: () => NOW, deviceId });
  world.email = `owner.${hex.slice(0, 6)}@household.example`;
  world.devices[0].serialNumber = `SN${hex.slice(0, 10)}`;
  world.devices[1].serialNumber = 87654321;
  world.secrets.add(world.email);
  return world;
}

async function probe(world) {
  const sent = [];
  const transport = async (req) => {
    sent.push(req);
    return world.transport(req);
  };
  const result = await runProbe({
    transport, ...world.credentials(), now: () => NOW, timeZone: 'Europe/Brussels',
  });
  return { ...result, sent };
}

test('probe: every step runs read-only against the fake Itho, and the snapshot holds nothing personal', async () => {
  const world = randomWorld();
  const { parts, secrets, sent } = await probe(world);
  assert.deepEqual(parts.probe.steps, {
    config: 'ok',
    login: 'ok',
    'heat pumps': 'ok',
    latestmetrics: 'ok',
    'report logTypeId=3': 'ok',
    'report logTypeId=2': 'ok',
    errornotifications: 'ok',
  });
  for (const req of sent) assert.equal(refusal(req, config), null, `${req.method} ${req.url}`);
  assert.deepEqual(world.portalHits, []);

  const snapshot = anonymise(parts, secrets);
  const text = JSON.stringify(snapshot).toLowerCase();
  for (const value of [...world.secrets, world.deviceId, world.devices[0].serialNumber, '87654321', world.email]) {
    if (value.length >= 6) assert.ok(!text.includes(value.toLowerCase()), `the snapshot holds ${value.slice(0, 12)}…`);
  }
  assert.ok(!/eyJ[A-Za-z0-9_-]+\./.test(text), 'no JWT');
  assert.ok(Object.keys(snapshot.latestmetrics.results).includes(DEVICE_ID), 'the device id is the placeholder');
  assert.equal(snapshot.config.authConfig.api_key, '[redacted]');
  assert.equal(snapshot.signIn.api, 'CombinedSigninAndSignup');
  assert.ok(!JSON.stringify(snapshot.signIn).includes('StateProperties'), 'no transaction id from the page');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
  try {
    assert.deepEqual(writeSnapshot(dir, snapshot), [], 'the fake serves the saved answers: no differences');
    assert.deepEqual(fs.readdirSync(dir).sort(), [
      'config.json', 'diff.txt', 'errornotifications.json', 'latestmetrics.json', 'probe.json', 'report-day-logtype-2.json',
      'report-day-logtype-3.json', 'sign-in.json',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probe: a value that only differs in case from a secret stops the snapshot', () => {
  assert.throws(() => anonymise({ note: 'abcdef-123456' }, ['ABCDEF-123456']), /nothing was written/);
});

test('probe: the diff names a renamed metric, a removed category and a changed error-log format', async () => {
  const world = randomWorld();
  const metrics = fixture('latestmetrics.json');
  for (const m of metrics.results[DEVICE_ID].metrics) if (m.name === 'T_BoilTop') m.name = 'T_BoilTopC';
  world.metrics = metrics;
  world.report = fixture('report-day.json').filter((s) => s.dataCategory !== 439);
  world.errorLog = fixture('errornotifications.json').map((e) => ({ ...e, description: e.description.replace(/^(\d+) - /, '') }));
  const { parts, secrets } = await probe(world);
  const lines = compareSnapshot(anonymise(parts, secrets));
  for (const line of [
    '- metric T_BoilTop (lib/contract.js) is missing',
    '+ metric T_BoilTopC (not in test/fixtures/latestmetrics.json)',
    '- metric T_BoilTop (in test/fixtures/latestmetrics.json)',
    '~ report logTypeId=3: report category 439 (ground heat taken) is missing',
    '- report logTypeId=3: category 439 (in test/fixtures/report-day.json)',
    '~ errornotifications: a description does not start with "<code> - "',
  ]) assert.ok(lines.includes(line), `${line}\n in\n${lines.join('\n')}`);
});

test('probe: the e-mail address and password are read without echo', async () => {
  const input = new EventEmitter();
  Object.assign(input, {
    isTTY: true,
    raw: false,
    setRawMode(on) {
      this.raw = on;
    },
    setEncoding() {},
    resume() {},
    pause() {},
  });
  let shown = '';
  const output = {
    write: (s) => {
      shown += s;
    },
  };
  const answer = askHidden('Password: ', { input, output });
  assert.equal(input.raw, true);
  input.emit('data', 'pass');
  input.emit('data', 'x\u007fword\r');
  assert.equal(await answer, 'password');
  assert.equal(input.raw, false);
  assert.equal(shown, 'Password: \n');
  await assert.rejects(askHidden('x', { input: { isTTY: false }, output }), /in a terminal/);
});
