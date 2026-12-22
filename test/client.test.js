'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { URL } = require('url');
const { AppCore } = require('../lib/core');
const { parseConfig } = require('../lib/config');
const { READ_ONLY_PATHS } = require('../lib/client');
const { IthoClient } = require('../lib/client');
const { passwordLogin } = require('../lib/login');
const { Problems } = require('../lib/problems');

const LISTENER = { onMetrics() {}, onMetricsError() {} };
const {
  API_KEY, APP_ID, CONFIG_URL, DEVICE_ID, ithoWorld, manualTimers, memoryStore, portalConfig,
} = require('./helpers');

const DEVICE_2 = '00000000-0000-4000-8000-000000000003';

function makeCore({ worldOpts = {}, now, settings = {} } = {}) {
  let clock = now || Date.parse('2026-12-14T10:00:00Z');
  const nowFn = () => clock;
  const world = ithoWorld({ now: nowFn, ...worldOpts });
  const store = memoryStore(settings);
  const logs = [];
  const timers = manualTimers();
  const core = new AppCore({
    settings: store,
    transport: world.transport,
    log: (line) => logs.push(line),
    timers,
    now: nowFn,
  });
  return {
    world,
    store,
    logs,
    timers,
    core,
    advance: (ms) => {
      clock += ms;
    },
    now: nowFn,
    login: (extra = {}) => core.login({ ...world.credentials(), ...extra }),
  };
}

/** A core with a stored login, as after pairing. */
async function paired(opts) {
  const h = makeCore(opts);
  await h.login();
  h.world.calls.length = 0;
  return h;
}

const monitoringCalls = (world) => world.calls.filter((c) => new URL(c.url).host === 'id-monitoring-api.azurewebsites.net');

test('config.php parsing (served as text/html) and required fields', () => {
  const cfg = parseConfig(JSON.stringify(portalConfig()));
  assert.equal(cfg.monitoringBaseUrl, 'https://id-monitoring-api.azurewebsites.net/');
  assert.equal(cfg.authEndpoint, 'https://itho-tussenlaag.bettywebblocks.com');
  assert.equal(cfg.clientId, APP_ID);
  assert.equal(cfg.apiKey, API_KEY);
  assert.equal(cfg.portalUrl, 'https://monitoring.climateforlife.nl/');
  assert.equal(parseConfig(JSON.stringify(portalConfig({ authConfig: { ...portalConfig().authConfig, redirect_uri: 'https://monitoring.climateforlife.nl' } }))).portalUrl,
    'https://monitoring.climateforlife.nl/');
  assert.throws(() => parseConfig('<html>'), (err) => err.code === 'config_unavailable' && !err.message.includes('<html>'));
  assert.throws(() => parseConfig(JSON.stringify({ ...portalConfig(), monitoringBaseUrl: 'http://insecure.invalid/' })), /monitoringBaseUrl/);
});

test('config: the last good copy is kept when a refresh fails', async () => {
  const { core, store } = makeCore();
  await core.config.refresh({ force: true });
  const good = store.value('config');
  core.config.transport = async () => ({ status: 503, body: '' });
  const cfg = await core.config.refresh({ force: true });
  assert.deepEqual(cfg, good);
  core.config.transport = async () => ({ status: 200, body: '{"broken":' });
  assert.deepEqual(await core.config.refresh({ force: true }), good);
});

test('pairing: e-mail address and password log in; discovery lists only WPU devices', async () => {
  const { core, world, store } = makeCore();
  await core.start();
  const devices = await core.login(world.credentials());
  assert.deepEqual(devices, [{ deviceIdent: DEVICE_ID, type: 'WPU', model: '5G - 00000' }]);
  const session = store.value('session');
  assert.equal(session.state, world.state);
  assert.equal(session.refreshToken, world.refreshToken);
  assert.equal(session.appId, APP_ID);
  assert.ok(!JSON.stringify(session).includes('mailbox.test'), 'e-mail address in the session');
  assert.deepEqual(store.value('credentials'), world.credentials());
  assert.equal(store.value('loginExpired'), false);
  assert.equal(world.calls.filter((c) => c.url === CONFIG_URL).length, 1);
  assert.deepEqual(world.portalHits, []);
});

test('pairing: a refused login stores nothing and does not expire anything', async () => {
  const { core, world, store } = makeCore({ worldOpts: { loginMode: 'wrong-password' } });
  const expired = [];
  core.on('login_expired', () => expired.push(1));
  await assert.rejects(core.login(world.credentials()), { code: 'bad_credentials' });
  await assert.rejects(core.login({ email: ' ', password: '' }), { code: 'bad_credentials' });
  assert.equal(store.value('session'), null);
  assert.equal(store.value('credentials'), null);
  assert.deepEqual(expired, []);
  assert.equal(world.selfAssertedCalls, 1);
});

test('pairing: a second submit while one runs joins it', async () => {
  const { core, world } = makeCore();
  const [a, b] = await Promise.all([core.login(world.credentials()), core.login(world.credentials())]);
  assert.deepEqual(a, b);
  assert.equal(world.loginCalls, 1);
});

test('repair: every heat pump already added must stay visible; an account without one is refused', async () => {
  const { core, world, store } = makeCore();
  await assert.rejects(core.login({ ...world.credentials(), deviceIds: ['00000000-0000-4000-8000-0000000000ff'] }), { code: 'device_not_found' });
  world.devices = [];
  await assert.rejects(core.login(world.credentials()), { code: 'no_devices' });
  assert.equal(store.value('credentials'), null);
});

test('repair after an expiry clears it and announces the new login', async () => {
  const { core, world, store } = await paired();
  core.sessions.markExpired('test');
  const replaced = [];
  core.on('session_replaced', () => replaced.push(1));
  await core.login({ ...world.credentials(), deviceIds: [DEVICE_ID] });
  assert.equal(core.loginExpired, false);
  assert.equal(store.value('loginBackoff'), null);
  assert.deepEqual(replaced, [1]);
});

test('latestmetrics: signed POST with state appended, parsed answer', async () => {
  const { core, world } = await paired();
  const json = await core.client.latestMetrics(DEVICE_ID);
  assert.ok(json.results[DEVICE_ID]);
  const [call] = monitoringCalls(world);
  assert.equal(call.method, 'POST');
  assert.equal(call.url, `https://id-monitoring-api.azurewebsites.net/api/v2/realtimemetrics/latestmetrics?state=${world.state}`);
  assert.equal(call.body, JSON.stringify({ DeviceIdList: [DEVICE_ID] }));
  assert.equal(call.headers['Content-Type'], 'application/json');
  assert.match(call.headers.Authorization, new RegExp(`^Hmac ${APP_ID}:[A-Za-z0-9+/=]+:[0-9a-f-]{36}:\\d+:${world.state}$`));
});

test('errornotifications: signed GET, & before state', async () => {
  const { core, world } = await paired();
  const json = await core.client.errorNotifications(DEVICE_ID);
  assert.equal(json.length, 4);
  const [call] = monitoringCalls(world);
  assert.equal(call.method, 'GET');
  assert.equal(call.body, undefined);
  assert.equal(call.url, `https://id-monitoring-api.azurewebsites.net/api/v2/devices/${DEVICE_ID}/errornotifications/?start=0&take=1036800&logTypeId=2&state=${world.state}`);
});

test('a 401 renews the session once and retries', async () => {
  const {
    core, world, store, advance,
  } = await paired();
  advance(11 * 60 * 1000);
  world.force401 = 1;
  await core.client.latestMetrics(DEVICE_ID);
  assert.equal(world.renewCalls, 1);
  assert.equal(store.value('session').state, world.state);
  assert.equal(monitoringCalls(world).length, 2);
});

test('two devices hitting a 401 together share one renewal', async () => {
  const { core, world, advance } = await paired();
  advance(11 * 60 * 1000);
  world.force401 = 2;
  await Promise.all([core.client.latestMetrics(DEVICE_ID), core.client.errorNotifications(DEVICE_ID)]);
  assert.equal(world.renewCalls, 1);
});

test('a session is renewed by the first request within 10 minutes of its expiry', async () => {
  const { core, world, advance } = await paired();
  advance(49 * 60 * 1000);
  await core.client.latestMetrics(DEVICE_ID);
  assert.equal(world.renewCalls, 0);
  advance(2 * 60 * 1000);
  await core.client.latestMetrics(DEVICE_ID);
  assert.equal(world.renewCalls, 1);
});

test('a rejected renewal falls back to a full login with the stored credentials', async () => {
  const {
    core, world, store, advance,
  } = await paired();
  advance(11 * 60 * 1000);
  world.renewMode = 'reject';
  world.force401 = 1;
  await core.client.latestMetrics(DEVICE_ID);
  assert.equal(world.loginCalls, 2);
  assert.equal(store.value('session').state, world.state);
  assert.equal(core.loginExpired, false);
});

test('callers needing a new session together share one login', async () => {
  const { core, world, advance } = await paired({ worldOpts: { renewMode: 'reject' } });
  advance(6 * 60 * 1000);
  await Promise.all([core.sessions.renew(), core.sessions.renew(), core.sessions.renew()]);
  assert.equal(world.loginCalls, 2);
});

test('a refused password expires the login once, with no further attempts until repair', async () => {
  const {
    core, world, store, advance,
  } = await paired({ worldOpts: { renewMode: 'reject' } });
  advance(11 * 60 * 1000);
  const expired = [];
  core.on('login_expired', (reason) => expired.push(reason));
  world.loginMode = 'wrong-password';
  world.force401 = 5;
  await assert.rejects(core.client.latestMetrics(DEVICE_ID), { code: 'login_expired' });
  await assert.rejects(core.client.latestMetrics(DEVICE_ID), { code: 'login_expired' });
  await assert.rejects(core.sessions.renew(), { code: 'login_expired' });
  await assert.rejects(core.refreshMetrics(), { code: 'login_expired' });
  assert.equal(expired.length, 1);
  assert.match(expired[0], /^login selfasserted: refused/);
  assert.equal(store.value('loginExpired'), true);
  assert.equal(world.selfAssertedCalls, 2);
  world.loginMode = 'ok';
  await core.login({ ...world.credentials(), deviceIds: [DEVICE_ID] });
  assert.equal(core.loginExpired, false);
});

test('two-step verification is fatal too: no retry loop', async () => {
  const { core, world, advance } = await paired({ worldOpts: { renewMode: 'reject' } });
  advance(6 * 60 * 1000);
  world.loginMode = 'mfa';
  await assert.rejects(core.sessions.renew(), (err) => err.code === 'login_expired' && err.step === 'confirmed');
  await assert.rejects(core.sessions.renew(), { code: 'login_expired' });
  assert.equal(world.loginCalls, 2);
});

test('a failing login backs off: at most one per 15 minutes, doubling, kept across restarts', async () => {
  const {
    core, world, store, advance,
  } = await paired({ worldOpts: { renewMode: 'reject' } });
  advance(61 * 60 * 1000); // the session has expired, so a failed renewal leads to a login
  world.loginMode = 'initiate-503';
  await assert.rejects(core.sessions.renew(), (err) => err.code === 'login_failed' && err.transient === true);
  assert.equal(world.loginCalls, 2);
  await assert.rejects(core.sessions.renew(), /waits until/);
  advance(14 * 60 * 1000);
  await assert.rejects(core.sessions.renew(), /waits until/);
  assert.equal(world.loginCalls, 2);
  advance(60 * 1000);
  await assert.rejects(core.sessions.renew(), { code: 'login_failed' });
  assert.equal(world.loginCalls, 3);
  assert.deepEqual(store.value('loginBackoff').failures, 2);
  // the second failure waits 30 minutes, and a restarted app keeps the wait
  const restarted = new AppCore({
    settings: store, transport: world.transport, timers: manualTimers(), now: core.now,
  });
  advance(29 * 60 * 1000);
  await assert.rejects(restarted.sessions.renew(), /waits until/);
  advance(60 * 1000);
  world.loginMode = 'ok';
  await restarted.sessions.renew();
  assert.equal(world.loginCalls, 4);
  assert.equal(store.value('loginBackoff').failures, 2, 'a password that checks out does not prove the login works');
  await restarted.client.latestMetrics(DEVICE_ID);
  assert.equal(store.value('loginBackoff').failures, 0, 'Itho accepting a request does');
  assert.equal(restarted.loginExpired, false);
});

test('a transient renewal failure retries the renewal while the session is still valid', async () => {
  const { core, world, advance } = await paired({ worldOpts: { renewMode: 'error500' } });
  advance(6 * 60 * 1000);
  await assert.rejects(core.sessions.renew(), (err) => err.transient === true);
  assert.equal(world.loginCalls, 1);
  assert.equal(core.loginExpired, false);
});

test('a session that expired while Itho was down is replaced by a full login', async () => {
  const { core, world, advance } = await paired({ worldOpts: { renewMode: 'error500' } });
  advance(61 * 60 * 1000);
  await core.sessions.renew();
  assert.equal(world.loginCalls, 2);
  assert.equal(core.sessions.session.state, world.state);
});

test('HTTP errors and non-JSON bodies become safe errors', async () => {
  const { core, world } = await paired();
  world.fail500 = true;
  await assert.rejects(core.client.latestMetrics(DEVICE_ID), (err) => err.code === 'http_error' && err.message === 'latestmetrics: HTTP 500');
});

test('discovery: GraphQL query and headers as the portal sends them', async () => {
  const { world, login } = makeCore();
  await login();
  const address = world.calls.find((c) => c.url.includes('/user/address'));
  assert.equal(address.url, `https://itho-tussenlaag.bettywebblocks.com/api/mon-portal/user/address?state=${world.state}&application_id=${APP_ID}`);
  assert.equal(address.headers.state, world.state);
  assert.equal(address.headers['application-id'], APP_ID);
  const gql = world.calls.find((c) => c.url === 'https://graphql.example.invalid/graphql');
  assert.equal(JSON.parse(gql.body).query,
    '{ allAddress(where: {id: {eq: 101}}) { results { id devices { deviceIdent serialNumber deviceModel { name deviceType { name } } } } } }');
});

test('every monitoring request uses a read-only allowlisted path', async () => {
  const { core, world } = await paired();
  await core.client.latestMetrics(DEVICE_ID);
  await core.client.errorNotifications(DEVICE_ID);
  const allowed = [
    READ_ONLY_PATHS.latestMetrics(),
    READ_ONLY_PATHS.errorNotifications(DEVICE_ID).split('?')[0],
  ].map((p) => `/api/${p}`);
  for (const call of monitoringCalls(world)) {
    assert.ok(allowed.includes(new URL(call.url).pathname), call.url.split('?')[0]);
  }
  assert.deepEqual(Object.keys(READ_ONLY_PATHS), ['latestMetrics', 'errorNotifications', 'report']);
  assert.throws(() => core.client.latestMetrics('../../etc'), { code: 'bad_response' });
});

test('nonce is a fresh UUID per request', async () => {
  const { core, world } = await paired();
  await core.client.latestMetrics(DEVICE_ID);
  await core.client.latestMetrics(DEVICE_ID);
  const nonces = monitoringCalls(world).map((c) => c.headers.Authorization.split(':')[2]);
  assert.notEqual(nonces[0], nonces[1]);
  assert.ok(nonces.every((n) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(n)));
  assert.ok(crypto.randomUUID);
});

test('latestmetrics: one call for several heat pumps', async () => {
  const { core, world } = await paired();
  await core.client.latestMetrics([DEVICE_ID, DEVICE_2]);
  const [call] = monitoringCalls(world);
  assert.equal(call.body, JSON.stringify({ DeviceIdList: [DEVICE_ID, DEVICE_2] }));
  assert.throws(() => core.client.latestMetrics([]), { code: 'bad_response' });
});

test('shared poll: every attached heat pump gets the one answer, or the error', async () => {
  const { core, world, timers } = await paired();
  const seen = [];
  const listener = (id) => ({
    onMetrics: (json) => seen.push([id, Boolean(json.results)]),
    onMetricsError: (err) => seen.push([id, err.code]),
  });
  core.attach(DEVICE_ID, listener('a'));
  core.attach(DEVICE_2, listener('b'));
  assert.ok(timers.delays().includes(1000));
  await core.pollMetrics();
  assert.equal(world.metricsCalls, 1);
  assert.deepEqual(seen, [['a', true], ['b', true]]);
  world.fail500 = true;
  await assert.rejects(core.pollMetrics(), { code: 'http_error' });
  assert.deepEqual(seen.slice(2), [['a', 'http_error'], ['b', 'http_error']]);
  core.detach(DEVICE_ID);
  core.detach(DEVICE_2);
  assert.equal(core.metricsPoller.running, false);
});

test('report requests run one at a time, across heat pumps', async () => {
  let active = 0;
  let most = 0;
  const client = new IthoClient({
    transport: async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      active -= 1;
      return { status: 200, body: '[]' };
    },
    config: { ensure: async () => parseConfig(JSON.stringify(portalConfig())), ageMs: () => 0 },
    sessions: { ensureFresh: async () => ({ state: 's', appId: APP_ID }), accepted() {} },
  });
  await Promise.all([client.report(DEVICE_ID), client.report(DEVICE_2), client.report(DEVICE_ID)]);
  assert.equal(most, 1);
});

const MIN = 60 * 1000;

test('an expiry already due after a renewal counts as unknown; renewals never loop', async () => {
  const h = await paired();
  h.world.expiresInMs = 30 * 1000;
  h.advance(51 * MIN);
  await h.core.client.latestMetrics(DEVICE_ID);
  assert.equal(h.world.renewCalls, 1);
  assert.equal(h.store.value('session').expiresAt, null);
  // an hour of polls every 5 minutes: an unknown expiry is renewed 30 minutes after the session came
  for (let i = 0; i < 12; i += 1) {
    h.advance(5 * MIN);
    await h.core.client.latestMetrics(DEVICE_ID);
  }
  assert.equal(h.world.renewCalls, 3);
});

test('the renewal endpoint is called at most once every 5 minutes', async () => {
  const h = await paired();
  h.advance(11 * MIN);
  await h.core.sessions.renew();
  const { state } = h.store.value('session');
  const again = await h.core.sessions.renew();
  assert.equal(h.world.renewCalls, 1);
  assert.equal(again.state, state);
});

test('a 401 that a new session does not cure fails the request', async () => {
  const h = await paired();
  h.world.force401 = 1000;
  await assert.rejects(h.core.client.latestMetrics(DEVICE_ID), { code: 'auth_rejected' });
  assert.equal(h.world.renewCalls, 0, 'a session from a login less than 5 minutes old is kept');
  assert.equal(monitoringCalls(h.world).length, 2);
  h.advance(6 * MIN);
  await assert.rejects(h.core.client.latestMetrics(DEVICE_ID), { code: 'http_error' });
  assert.equal(h.world.renewCalls, 1);
});

test('a session Itho refuses right after a fresh login counts as a failed login: logins back off to 4 hours, a good password does not reset that, and it is a data problem', async () => {
  const h = await paired();
  const fired = [];
  h.core.on('data_problem', (what) => fired.push(what));
  h.world.force401 = 100000;
  const loginsAt = [];
  let logins = h.world.loginCalls;
  for (let t = 0; t < 24 * 60; t += 5) {
    await h.core.client.latestMetrics(DEVICE_ID).catch(() => {});
    h.core.problems.check();
    if (h.world.loginCalls > logins) loginsAt.push(t);
    logins = h.world.loginCalls;
    h.advance(5 * MIN);
  }
  const gaps = loginsAt.slice(1).map((t, i) => t - loginsAt[i]);
  assert.ok(loginsAt.length <= 10, `${loginsAt.length} logins in 24 hours, at minute ${loginsAt.join(', ')}`);
  assert.ok(gaps.every((g, i) => i === 0 || g >= gaps[i - 1]), `the gaps grow: ${gaps.join(', ')}`);
  assert.ok(gaps.slice(-2).every((g) => g >= 240 && g <= 250), `then stay at 4 hours: ${gaps.join(', ')}`);
  assert.equal(h.core.loginExpired, false, 'a refusal is not a wrong password');
  const refused = h.core.problems.list().filter((p) => p.area === 'login');
  assert.equal(refused.length, 1, JSON.stringify(h.core.problems.list()));
  assert.deepEqual(fired, [`Login: ${refused[0].what}`], 'the Flow fires once');
  // Itho accepts again: the next request works, and the problem and the back-off are over
  h.world.force401 = 0;
  h.advance(4 * 60 * MIN);
  await h.core.client.latestMetrics(DEVICE_ID);
  assert.deepEqual(h.core.problems.list().filter((p) => p.area === 'login'), []);
  assert.equal(h.store.value('loginBackoff').failures, 0);
});

/** Hold the requests whose URL contains `part` until the returned release is called. */
function holdRequests(sessions, part) {
  const send = sessions.transport;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  sessions.transport = async (req) => {
    if (req.url.includes(part)) await gate;
    return send(req);
  };
  return release;
}

test('removing the last heat pump while a renewal runs fails that request with a clear error, not a crash', async () => {
  const h = await paired();
  h.advance(55 * MIN); // the session is due for renewal
  const release = holdRequests(h.core.sessions, '/sso/session/validate');
  const request = h.core.client.latestMetrics(DEVICE_ID);
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  const expired = [];
  h.core.on('login_expired', (reason) => expired.push(reason));
  h.core.remove(DEVICE_ID); // the last heat pump: the login is forgotten
  release();
  await assert.rejects(request, (err) => err.name === 'IthoError' && err.code === 'login_failed');
  assert.deepEqual(expired, [], 'no "login expired" notice for a login the user removed');
  assert.equal(h.core.loginExpired, false);
});

test('a repair while a refused session waits for the configuration replaces it without a second login', async () => {
  const h = await paired();
  h.advance(11 * MIN);
  await h.core.sessions.renew(); // the session now comes from a renewal
  const refused = h.store.value('session');
  const { config } = h.core;
  const ensure = config.ensure.bind(config);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let first = true;
  config.ensure = async () => {
    if (first) {
      first = false;
      await gate;
    }
    return ensure();
  };
  const after = h.core.sessions.afterRefusal(refused);
  await h.login(); // the repair
  const logins = h.world.loginCalls;
  release();
  const session = await after;
  assert.equal(h.world.loginCalls, logins, 'no login after the repair');
  assert.equal(session.state, h.store.value('session').state);
});

test('an HTTP 404 on one heat pump\'s fault log or history is that heat pump\'s problem: another one\'s success does not end it', async () => {
  let clock = Date.parse('2026-12-14T10:00:00Z');
  const fired = [];
  const problems = new Problems({ now: () => clock, onLasting: (what) => fired.push(what) });
  const client = new IthoClient({
    transport: async (req) => ({ status: req.url.includes(DEVICE_ID) ? 404 : 200, body: '[]' }),
    config: { ensure: async () => parseConfig(JSON.stringify(portalConfig())), ageMs: () => 0 },
    sessions: { ensureFresh: async () => ({ state: 's', appId: APP_ID }), accepted() {} },
    problems,
    now: () => clock,
  });
  // a problem the other heat pump found in its own answers is not the client's to end
  problems.seen(DEVICE_2, 'history', 'report category 439 (ground heat taken) is missing');
  for (const ask of [(id) => client.report(id), (id) => client.errorNotifications(id)]) {
    await assert.rejects(ask(DEVICE_ID), { status: 404 });
    clock += 30 * MIN;
    await ask(DEVICE_2);
    clock += 31 * MIN;
    await assert.rejects(ask(DEVICE_ID), { status: 404 });
  }
  assert.deepEqual(problems.list().map((p) => [p.scope, p.area]), [[DEVICE_2, 'history'], [DEVICE_ID, 'history'], [DEVICE_ID, 'faults']]);
  assert.equal(fired.length, 3, 'each fired once, an hour after it began');
});

test('a report answer may be up to 16 MiB: a year at the density of a measured week is about 5 MB', async () => {
  const asked = [];
  const client = new IthoClient({
    transport: async (req) => {
      asked.push(req);
      return { status: 200, body: '[]' };
    },
    config: { ensure: async () => parseConfig(JSON.stringify(portalConfig())), ageMs: () => 0 },
    sessions: { ensureFresh: async () => ({ state: 's', appId: APP_ID }), accepted() {} },
  });
  await client.report(DEVICE_ID, { takeMinutes: 525600 });
  assert.equal(asked[0].maxBytes, 16 * 1024 * 1024);
});

test('a corrected password is not answered with the previous attempt\'s error', async () => {
  const { core, world } = makeCore();
  const wrong = core.login({ email: world.email, password: 'a-wrong-password' });
  const right = core.login(world.credentials());
  await assert.rejects(wrong, { code: 'bad_credentials' });
  assert.deepEqual(await right, [{ deviceIdent: DEVICE_ID, type: 'WPU', model: '5G - 00000' }]);
});

test('a renewal that finishes after a repair does not overwrite the repaired login', async () => {
  const h = await paired();
  h.advance(11 * MIN);
  let release;
  let started;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const begun = new Promise((resolve) => {
    started = resolve;
  });
  const inner = h.core.sessions.transport;
  h.core.sessions.transport = async (req) => {
    if (!req.url.includes('/sso/session/validate')) return inner(req);
    const res = await inner(req);
    started();
    await gate;
    return res;
  };
  const renewal = h.core.sessions.renew();
  await begun;
  await h.core.login({ ...h.world.credentials(), deviceIds: [DEVICE_ID] });
  const repaired = h.store.value('session').state;
  release();
  await renewal;
  assert.equal(h.store.value('session').state, repaired);
  assert.equal(repaired, h.world.state);
});

test('an unknown expiry counts as still valid, so one failed renewal does not log in again', async () => {
  const h = await paired({ worldOpts: { renewMode: 'error500' } });
  h.store.put('session', { ...h.store.value('session'), expiresAt: null });
  h.advance(11 * MIN);
  await assert.rejects(h.core.sessions.renew(), (err) => err.transient === true);
  assert.equal(h.world.loginCalls, 1);
});

test('a renewed session that Itho refuses is replaced by one full login, and the values come again', async () => {
  const h = await paired();
  h.world.refuseRenewed = true;
  h.advance(59 * MIN); // due for renewal: the renewed session is refused
  const json = await h.core.client.latestMetrics(DEVICE_ID);
  assert.ok(json.results[DEVICE_ID]);
  assert.equal(h.world.renewCalls, 1);
  assert.equal(h.world.loginCalls, 2, 'one full login after the refusal');
  assert.equal(h.core.loginExpired, false);
});

test('a hiccup after B2C accepted the password is retried later, not a dead login; two-step and access_denied stay fatal', async () => {
  const config = parseConfig(JSON.stringify(portalConfig()));
  const world = ithoWorld({ loginMode: 'callback-400' });
  await assert.rejects(passwordLogin({ transport: world.transport, config, ...world.credentials() }),
    (err) => err.code === 'login_failed' && err.transient === true && err.step === 'sso-return');
  world.loginMode = 'mfa';
  await assert.rejects(passwordLogin({ transport: world.transport, config, ...world.credentials() }),
    (err) => err.code === 'login_two_step' && !err.transient);
  world.loginMode = 'form-error';
  await assert.rejects(passwordLogin({ transport: world.transport, config, ...world.credentials() }),
    (err) => err.code === 'login_unsupported' && !err.transient);

  // the app's automatic login: the hiccup backs off and keeps the login
  const h = await paired({ worldOpts: { renewMode: 'reject' } });
  const expired = [];
  h.core.on('login_expired', () => expired.push(1));
  h.advance(61 * MIN);
  h.world.loginMode = 'callback-400';
  await assert.rejects(h.core.sessions.renew(), { code: 'login_failed' });
  assert.equal(h.core.loginExpired, false);
  assert.deepEqual(expired, []);
  h.advance(16 * MIN);
  h.world.loginMode = 'ok';
  await h.core.sessions.renew();
  assert.equal(h.core.loginExpired, false);
});

test('removing the last heat pump forgets the e-mail address, password and session; an app stop keeps them', async () => {
  const h = await paired();
  h.core.attach(DEVICE_ID, LISTENER);
  h.core.detach(DEVICE_ID); // the app stops
  assert.ok(h.core.sessions.credentials);
  h.core.attach(DEVICE_ID, LISTENER);
  h.core.remove(DEVICE_ID); // the heat pump is deleted
  assert.equal(h.core.sessions.credentials, null);
  assert.equal(h.core.sessions.session, null);
  assert.equal(h.core.status().account, null);
});

test('the Flow action "read the values now" polls at most once per 2 minutes, also during a back-off', async () => {
  const h = await paired();
  const requests = () => h.world.calls.filter((r) => r.url.includes('/latestmetrics')).length;
  h.core.attach(DEVICE_ID, LISTENER);
  await h.core.pollMetrics();
  const calls = requests();
  await h.core.refreshMetrics();
  await h.core.refreshMetrics();
  assert.equal(requests(), calls, 'a poll ran less than 2 minutes ago');
  h.advance(3 * MIN);
  await h.core.refreshMetrics();
  assert.equal(requests(), calls + 1);
  h.world.fail500 = true;
  h.advance(3 * MIN);
  await assert.rejects(h.core.refreshMetrics(), { code: 'http_error' });
  assert.equal(requests(), calls + 2);
  await assert.rejects(h.core.refreshMetrics(), { code: 'http_error' });
  assert.equal(requests(), calls + 2, 'the failure of a moment ago is the answer');
  h.world.fail500 = false;
  h.advance(3 * MIN);
  await h.core.refreshMetrics();
  assert.equal(requests(), calls + 3, 'Itho works again, so do the values');
});

test('an HTML page with HTTP 200 does not prove the session works: the login back-off stays until Itho answers', async () => {
  const {
    core, world, store, advance,
  } = await paired({ worldOpts: { renewMode: 'reject' } });
  advance(61 * 60 * 1000); // the session has expired, so a failed renewal leads to a login
  world.loginMode = 'initiate-503';
  await assert.rejects(core.sessions.renew(), { code: 'login_failed' });
  advance(15 * 60 * 1000);
  world.loginMode = 'ok';
  await core.sessions.renew();
  assert.equal(store.value('loginBackoff').failures, 1);
  world.htmlOk = true;
  await assert.rejects(core.client.latestMetrics(DEVICE_ID), { code: 'bad_response' });
  assert.equal(store.value('loginBackoff').failures, 1, 'a maintenance page is not Itho accepting the session');
  world.htmlOk = false;
  await core.client.latestMetrics(DEVICE_ID);
  assert.equal(store.value('loginBackoff').failures, 0);
});

test('the Flow action "read the values now" waits for a poll that is already running', async () => {
  const h = await paired();
  let release;
  const latest = h.core.client.latestMetrics.bind(h.core.client);
  h.core.client.latestMetrics = async (ids) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return latest(ids);
  };
  let applied = false;
  h.core.attach(DEVICE_ID, {
    ...LISTENER,
    onMetrics: async () => {
      applied = true;
    },
  });
  const poll = h.core.metricsPoller.trigger();
  let done = false;
  const action = h.core.refreshMetrics().then(() => {
    done = true;
  });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(done, false, 'not before the values are in');
  release();
  await Promise.all([poll, action]);
  assert.equal(applied, true);
  h.core.stop();
});

test('deleting the last heat pump while Itho refuses its request reports no expired login', async () => {
  const h = await paired();
  const expired = [];
  h.core.on('login_expired', (reason) => expired.push(reason));
  h.core.attach(DEVICE_ID, LISTENER);
  const refused = h.core.sessions.session;
  h.core.remove(DEVICE_ID);
  await assert.rejects(h.core.sessions.afterRefusal(refused), { code: 'login_failed' });
  assert.deepEqual(expired, []);
  assert.equal(h.core.sessions.expired, false);
});

test('one login that Itho refuses for several kinds of request counts once, and another kind that works does not reset it', async () => {
  const h = await paired();
  const { sessions } = h.core;
  const session = { ...sessions.session, origin: 'login' };
  for (const what of ['latestmetrics', 'errornotifications', 'report', 'report']) sessions.refusedAfterLogin(session, what);
  assert.equal(h.store.value('loginBackoff').failures, 1);
  sessions.accepted('latestmetrics');
  sessions.accepted('errornotifications');
  assert.equal(h.store.value('loginBackoff').failures, 1, 'the report is still refused');
  sessions.accepted('report');
  assert.equal(h.store.value('loginBackoff').failures, 0);
});

test('a renewed session Itho refuses is a passing error, not a refused login', async () => {
  const h = await paired();
  h.advance(6 * MIN); // a session younger than 5 minutes is not renewed
  h.world.refuseRenewed = true;
  h.world.force401 = 1;
  await assert.rejects(h.core.client.latestMetrics(DEVICE_ID), (err) => err.code === 'http_error' && err.status === 401 && err.transient === true);
  assert.equal(h.store.value('loginBackoff'), null);
  assert.equal(h.core.loginExpired, false);
});

test('a repair while the app logs in by itself, or waits to renew, wins; and it ends the wait after failed logins', async () => {
  for (const [mode, step] of [['ok', '/sso/initiate'], ['wrong-password', '/sso/initiate'], ['ok', CONFIG_URL]]) {
    const h = await paired({ worldOpts: { renewMode: 'reject' } });
    h.advance(61 * MIN);
    h.store.put('loginBackoff', { nextAt: 0, failures: 3, refused: false });
    const { sessions } = h.core;
    const repaired = { ...sessions.session, state: '11111111-1111-4111-8111-111111111111', expiresAt: h.now() + 60 * MIN };
    const { ensure } = sessions.config;
    let replaced = false;
    const repair = () => {
      if (!replaced) sessions.replace(repaired, h.world.credentials());
      replaced = true;
    };
    if (step === CONFIG_URL) {
      sessions.config = {
        ensure: async () => {
          const config = await ensure.call(h.core.config);
          repair();
          return config;
        },
      };
    } else {
      const { login } = sessions;
      sessions.login = async (...args) => {
        h.world.loginMode = mode;
        try {
          return await login(...args);
        } finally {
          repair();
        }
      };
    }
    const session = await sessions.renew();
    assert.equal(session.state, repaired.state, `${mode} ${step}`);
    assert.equal(sessions.session.state, repaired.state);
    assert.deepEqual([sessions.expired, h.store.value('loginBackoff')], [false, null]);
  }
});

test('a refused request reads the portal configuration again, so a new key is used', async () => {
  const h = await paired();
  h.advance(20 * MIN);
  h.world.force401 = 1;
  h.world.calls.length = 0;
  await h.core.client.latestMetrics(DEVICE_ID);
  assert.equal(h.world.calls.filter(({ url }) => url === CONFIG_URL).length, 1);
});

test('an odd answer to the password, or a further step to finish, stops the app: the password is not sent again', async () => {
  for (const mode of ['odd-answer', 'terms']) {
    const h = await paired({ worldOpts: { renewMode: 'reject' } });
    h.advance(61 * MIN);
    h.world.loginMode = mode;
    const sent = h.world.selfAssertedCalls;
    await assert.rejects(h.core.client.latestMetrics(DEVICE_ID), mode);
    assert.deepEqual([h.core.loginExpired, h.world.selfAssertedCalls], [true, sent + 1], mode);
    h.advance(6 * 60 * MIN);
    await assert.rejects(h.core.client.latestMetrics(DEVICE_ID), { code: 'login_expired' });
    assert.equal(h.world.selfAssertedCalls, sent + 1, mode);
  }
});

test('an expired session is never used when its renewal fails; one that still runs is', async () => {
  const h = await paired({ worldOpts: { renewMode: 'error500' } });
  h.world.loginMode = 'initiate-503';
  h.advance(55 * MIN);
  assert.ok(await h.core.sessions.ensureFresh());
  h.advance(10 * MIN);
  await assert.rejects(h.core.sessions.ensureFresh());
});
