'use strict';

/*
 * No secret may reach a log line or an error message: not the e-mail
 * address or password, the session state, refresh token, api key (stored
 * or decoded), Authorization header, HMAC signature, GraphQL token, or any
 * JWT. The app runs against the fake Itho services through logins that
 * succeed and fail, renewals, polls and errors, and every captured log line,
 * thrown message and user-facing detail is checked.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { AppCore } = require('../lib/core');
const { redact } = require('../lib/log');
const { statusReport } = require('../lib/status');
const { WpuController } = require('../lib/wpu');
const {
  DEVICE_ID, TZ, ithoWorld, manualTimers, memoryStore,
} = require('./helpers');

function secretsOf(world) {
  const out = new Set(world.secrets);
  for (const value of [...world.secrets]) {
    const m = /^Hmac [^:]+:([^:]+):/.exec(value);
    if (m) out.add(m[1]);
  }
  return [...out].filter((s) => typeof s === 'string' && s.length >= 6);
}

test('no secret in any log line or error message', async () => {
  let clock = Date.parse('2026-12-14T10:00:00Z');
  const now = () => clock;
  const world = ithoWorld({ now });
  const logs = [];
  const errors = [];
  const details = [];
  const settings = memoryStore();
  const core = new AppCore({
    settings,
    transport: world.transport,
    log: (line) => logs.push(line),
    timers: manualTimers(),
    now,
  });
  const attempt = async (p) => {
    try {
      return await p;
    } catch (err) {
      errors.push(err.message);
      if (err.detail) details.push(err.detail);
      core.log('error:', err);
      return null;
    }
  };

  await core.start();

  // logins that fail at each kind of step, then one that works
  for (const mode of ['wrong-password', 'locked', 'mfa', 'captcha', 'form-error', 'no-token', 'initiate-503', 'forged']) {
    world.loginMode = mode;
    await attempt(core.login(world.credentials()));
  }
  await attempt(core.login({ email: world.email, password: `${world.password}-typo` }));
  world.loginMode = 'ok';
  await attempt(core.login(world.credentials()));

  // happy path and a 401 → renew → retry, with a bare-JWT renewal body
  await attempt(core.client.latestMetrics(DEVICE_ID));
  clock += 11 * 60 * 1000;
  world.renewMode = 'bare';
  world.force401 = 1;
  await attempt(core.client.latestMetrics(DEVICE_ID));

  // a rejected renewal: a full login with the stored credentials
  clock += 11 * 60 * 1000;
  world.renewMode = 'reject';
  world.force401 = 1;
  await attempt(core.client.latestMetrics(DEVICE_ID));
  world.renewMode = 'json-string';

  // a 500 and a transient renewal failure
  world.fail500 = true;
  await attempt(core.client.errorNotifications(DEVICE_ID));
  world.fail500 = false;
  world.renewMode = 'error500';
  await attempt(core.sessions.renew());

  // a device controller's poll errors go through the same redacting logger
  const deviceLogs = [];
  const controller = new WpuController({
    client: core.client,
    isLoginExpired: () => core.loginExpired,
    adapter: {
      deviceId: DEVICE_ID,
      getSettings: () => ({}),
      hasCapability: () => true,
      addCapability: async () => {},
      getCapabilityValue: () => null,
      setCapabilityValue: async () => {},
      getStoreValue: () => null,
      setStoreValue: async () => {},
      setAvailable: async () => {},
      setUnavailable: async () => {},
      setWarning: async () => {},
      unsetWarning: async () => {},
      trigger: async () => {},
      t: (k) => k,
      timeZone: () => TZ,
      log: core.wrapLog((...a) => deviceLogs.push(a.join(' '))),
      timers: manualTimers(),
    },
  });
  core.attach(DEVICE_ID, controller);
  world.fail500 = true;
  await attempt(core.pollMetrics());
  world.fail500 = false;

  // finally a password changed at Itho: renewal rejected, the login refused, login expired
  // (after the 15 minutes an automatic login waits for since the last one)
  clock += 16 * 60 * 1000;
  world.renewMode = 'reject';
  world.loginMode = 'wrong-password';
  world.force401 = 3;
  await attempt(core.client.latestMetrics(DEVICE_ID));
  await attempt(core.pollMetrics());

  // a direct attempt to log secrets is redacted too
  core.log(`state=${world.state}&refresh_token=${world.refreshToken}`, { Authorization: [...world.secrets].find((s) => s.startsWith('Hmac ')) });

  // the status page's event list and its diagnostics text carry the same lines
  const report = statusReport({
    app: core.status(), heatPumps: [], nowMs: clock, timeZone: TZ, language: 'en', version: '0', redact: (t) => core.redact(t),
  });
  const lines = [...logs, ...deviceLogs, ...errors, ...details, ...core.events.list().map((e) => e.text), report.text];
  assert.ok(logs.length > 10, `expected log output, got ${logs.length} lines`);
  assert.ok(lines.some((l) => /HTTP 401; renewing the session/.test(l)));
  assert.ok(lines.some((l) => /Logging in again with the stored/.test(l)));
  assert.ok(lines.some((l) => /Login selfasserted: credentials accepted/.test(l)));
  assert.ok(lines.some((l) => /Login expired/.test(l)));
  assert.ok(world.loginCalls >= 10);
  const secrets = secretsOf(world);
  assert.ok(secrets.includes(world.password) && secrets.includes(world.email));
  assert.ok(secrets.length > 10, 'the fake issued secrets');
  for (const line of lines) {
    for (const secret of secrets) {
      assert.ok(!line.includes(secret), `secret leaked into: ${line.slice(0, 80)}`);
    }
    assert.ok(!/eyJ[A-Za-z0-9_-]{10,}\./.test(line), 'JWT-shaped text in a log line');
  }
});

test('the stored login is on the redaction list, and the password never sits in the session', async () => {
  const world = ithoWorld();
  const store = memoryStore();
  const core = new AppCore({
    settings: store, transport: world.transport, timers: manualTimers(),
  });
  // a login that fails is redacted too, though nothing is stored
  world.loginMode = 'mfa';
  await assert.rejects(core.login(world.credentials()));
  assert.ok(core.secrets().includes(world.password));
  world.loginMode = 'ok';
  await core.login(world.credentials());
  assert.ok(core.secrets().includes(world.password) && core.secrets().includes(world.email));
  assert.equal(core.redact(`user ${world.email} pw ${world.password}`), 'user [redacted] pw [redacted]');
  assert.equal(core.redact(`user ${world.email.toUpperCase()}`), 'user [redacted]', 'an address that comes back in another case');
  assert.ok(!JSON.stringify(store.get('session')).includes(world.password));
});

test('a short password is redacted too', () => {
  for (const password of ['abc', 'x9']) {
    assert.equal(redact(`login with ${password} failed`, [password]), 'login with [redacted] failed');
  }
});
