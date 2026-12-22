'use strict';

/* Shared test doubles. Every identifier and key here is synthetic. */

const crypto = require('crypto');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { CAPABILITIES } = require('../lib/capabilities');
const { REPORT } = require('../lib/contract');
const { versionedStore } = require('../lib/store');
const { zonedTimeToUtc } = require('../lib/time');
const { WpuController } = require('../lib/wpu');

const DEVICE_ID = '00000000-0000-4000-8000-000000000001';
const APP_ID = '11111111-2222-4333-8444-555555555555';
const API_KEY = 'dGVzdC1rZXktMDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODk=';
const TZ = 'Europe/Brussels';
const CONFIG_URL = 'https://monitoring.climateforlife.nl/config.php';
const PORTAL_ORIGIN = 'https://monitoring.climateforlife.nl';
const BETTY = 'https://itho-tussenlaag.bettywebblocks.com';
const B2C = 'https://climateforlifeportal.b2clogin.com';
const B2C_TENANT = '/climateforlifeportal.onmicrosoft.com/B2C_1_SignUpandSignIn';
const SSO_CALLBACK = 'https://services.climateforlife.nl/sso/callback';

const KEYS = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const OTHER_KEYS = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_PEM = KEYS.publicKey.export({ type: 'spki', format: 'pem' });

function fixtureText(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
}

function fixture(name) {
  return JSON.parse(fixtureText(name));
}

/** The synthetic csrf and transId in the anonymised sign-in page. */
const SIGNIN_PAGE = fixtureText('b2c-signin.html');
const PAGE_CSRF = /"csrf":"([^"]+)"/.exec(SIGNIN_PAGE)[1];
const PAGE_TRANS_ID = /"transId":"([^"]+)"/.exec(SIGNIN_PAGE)[1];
const FORM_POST = fixtureText('b2c-form-post.html');
const FORM_CODE = /name="code" value="([^"]+)"/.exec(FORM_POST)[1];

function b64url(data) {
  return Buffer.from(data).toString('base64url');
}

function makeJwt(payload, { privateKey = KEYS.privateKey, alg = 'RS256' } = {}) {
  const h = b64url(JSON.stringify({ alg, typ: 'JWT' }));
  const p = b64url(JSON.stringify(payload));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

function sessionPayload({
  state, refreshToken, appId = APP_ID, expiresAt,
}) {
  return {
    session: {
      state,
      refresh_token: refreshToken,
      application_id: appId,
      ...(expiresAt === null ? {} : { expires_at: new Date(expiresAt).toISOString() }),
    },
    ...(expiresAt === null ? {} : { exp: Math.floor(expiresAt / 1000) }),
    user: { mailaddress: 'resident.person@mailbox.test', role: 'resident' },
    redirect_url: 'https://monitoring.climateforlife.nl/',
  };
}

function portalConfig(overrides = {}) {
  return {
    monitoringBaseUrl: 'https://id-monitoring-api.azurewebsites.net/',
    monPortalBaseUrl: 'https://itho-tussenlaag.bettywebblocks.com/api/mon-portal/',
    authConfig: {
      end_point: 'https://itho-tussenlaag.bettywebblocks.com',
      client_id: APP_ID,
      api_key: API_KEY,
      public_key: PUBLIC_PEM, // config.php serves one; the app ignores it (no signature check)
      redirect_uri: 'https://monitoring.climateforlife.nl/',
    },
    graphqlAuthenticationUrl: 'https://graphql.example.invalid/auth',
    graphqlEndpoint: 'https://graphql.example.invalid/graphql',
    ...overrides,
  };
}

function memoryStore(initial = {}) {
  const map = new Map();
  const raw = {
    get: (k) => (map.has(k) ? structuredClone(map.get(k)) : null),
    set: (k, v) => map.set(k, structuredClone(v)),
  };
  const values = versionedStore(raw);
  for (const [k, v] of Object.entries(initial)) values.set(k, v);
  return {
    ...raw,
    map,
    /** A value as the app reads it (lib/store.js), and one stored as the app stores it. */
    value: (k) => values.get(k),
    put: (k, v) => values.set(k, v),
    dump: () => JSON.stringify(Object.fromEntries(map)),
  };
}

/** A heat pump's store as a test sees it: `get` and `set` as the app reads and writes; `raw` as Homey holds it. */
function deviceStore() {
  const raw = new Map();
  const values = versionedStore({
    get: (k) => (raw.has(k) ? structuredClone(raw.get(k)) : null),
    set: (k, v) => raw.set(k, structuredClone(v)),
  });
  return { raw, get: (k) => values.get(k), set: (k, v) => values.set(k, v) };
}

/** Timers that run only when the test asks. */
function manualTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    pending,
    setTimeout: (fn, ms) => {
      seq += 1;
      pending.set(seq, { fn, ms });
      return seq;
    },
    clearTimeout: (id) => pending.delete(id),
    setInterval: (fn, ms) => {
      seq += 1;
      pending.set(seq, { fn, ms, interval: true });
      return seq;
    },
    clearInterval: (id) => pending.delete(id),
    delays: () => [...pending.values()].filter((t) => !t.interval).map((t) => t.ms),
  };
}

/**
 * Timers on a shared fake clock: runUntil(t) fires every timer due by t in
 * order, moving the clock to each one's time and letting its promises
 * settle, so app, renewal and device timers interleave as on a Homey.
 */
function clockTimers(start) {
  const clock = { now: start };
  let seq = 0;
  const pending = new Map();
  const settle = async () => {
    for (let i = 0; i < 3; i += 1) {
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
  };
  return {
    clock,
    now: () => clock.now,
    pending,
    setTimeout: (fn, ms) => {
      seq += 1;
      pending.set(seq, { fn, at: clock.now + Math.max(0, ms) });
      return seq;
    },
    clearTimeout: (id) => pending.delete(id),
    setInterval: (fn, ms) => {
      seq += 1;
      pending.set(seq, { fn, at: clock.now + ms, every: ms });
      return seq;
    },
    clearInterval: (id) => pending.delete(id),
    settle,
    async runFor(ms) {
      const until = clock.now + ms;
      for (let fired = 0; ; fired += 1) {
        if (fired > 100000) throw new Error('timer storm: over 100000 timers fired');
        let next = null;
        for (const [id, t] of pending) if (t.at <= until && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        const [id, t] = next;
        clock.now = Math.max(clock.now, t.at);
        if (t.every) t.at += t.every;
        else pending.delete(id);
        t.fn();
        await settle();
      }
      clock.now = until;
    },
  };
}

/** A report series as Itho serves it: float32 values and uint32 epoch seconds, base64, with the category's unit id. */
function reportOf(category, points, unit = (REPORT.categories.find((c) => c.id === category) || { unit: 30 }).unit) {
  const data = Buffer.alloc(points.length * 4);
  const ts = Buffer.alloc(points.length * 4);
  points.forEach(([label, value], i) => {
    data.writeFloatLE(value, i * 4);
    ts.writeUInt32LE(Date.parse(`${label}T00:00:00Z`) / 1000, i * 4);
  });
  return {
    dataCategory: category, dataUnit: unit, data: data.toString('base64'), timeStamps: ts.toString('base64'),
  };
}

function randomToken(prefix) {
  return `${prefix}-${crypto.randomBytes(12).toString('hex')}`;
}

function randomState() {
  const h = crypto.randomBytes(16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Independent re-implementation of the HMAC check, for the fake server. */
function hmacValid(req, apiKeyB64) {
  const m = /^Hmac ([^:]+):([^:]+):([^:]+):(\d+):(.+)$/.exec(req.headers.Authorization || '');
  if (!m) return false;
  const [, appId, sig, nonce, ts, state] = m;
  const hash = req.body ? crypto.createHash('md5').update(req.body).digest('base64') : '';
  const msg = appId + req.method + encodeURIComponent(req.url).toLowerCase() + ts + nonce + hash + state;
  const expected = crypto.createHmac('sha256', Buffer.from(apiKeyB64, 'base64')).update(msg).digest('base64');
  return expected === sig && new URL(req.url).searchParams.get('state') === state;
}

function cookieHas(req, name, value) {
  const header = (req.headers && req.headers.Cookie) || '';
  return header.split('; ').includes(`${name}=${value}`);
}

function formBody(body) {
  return Object.fromEntries(new URLSearchParams(body || ''));
}

/**
 * A fake of Itho's services. It rotates state and refresh token on every
 * renewal and login, checks HMAC signatures, and records every secret it
 * hands out.
 *
 * The login emulates Itho's answers (initiate's 302 and cookie, the
 * sign-in page, the request formats of SelfAsserted and confirmed) and B2C's
 * documented answers after that (`loginMode`):
 * 'ok' (form_post to Itho's SSO), 'redirect' (confirmed answers with a 302),
 * 'wrong-password', 'locked', 'mfa', 'captcha', 'form-error', 'odd-answer', 'terms', 'no-token',
 * 'callback-400' (a hiccup after B2C accepted the password), 'initiate-503',
 * 'page-500', 'forged'. `refuseRenewed` makes the API refuse every session
 * that came from a renewal. `signInPage`, `metrics`, `report` and
 * `errorLog` replace the saved answers, to emulate a change at Itho.
 */
function ithoWorld({
  now = () => Date.now(), renewMode = 'json-string', expiresInMs = 60 * 60 * 1000, loginMode = 'ok', deviceId = DEVICE_ID, freshMetrics = false,
} = {}) {
  const w = {
    deviceId,
    now,
    /** Stamp every value of a latestmetrics answer one minute before now, as Itho's live answers are. */
    freshMetrics,
    renewMode,
    loginMode,
    expiresInMs,
    email: 'resident.person@mailbox.test',
    password: `pw-${crypto.randomBytes(9).toString('hex')}`,
    rackCookie: randomToken('rack'),
    csrfCookie: randomToken('cpimcsrf'),
    loginCalls: 0,
    selfAssertedCalls: 0,
    portalHits: [],
    state: randomState(),
    refreshToken: randomToken('rt'),
    graphqlToken: randomToken('gql'),
    renewCalls: 0,
    renewedStates: new Set(),
    refuseRenewed: false,
    force401: 0,
    fail500: false,
    calls: [],
    secrets: new Set(),
    devices: [
      { deviceIdent: deviceId, serialNumber: 'SN-TEST-1', deviceModel: { name: '5G - 00000', deviceType: { name: 'WPU' } } },
      { deviceIdent: '00000000-0000-4000-8000-000000000002', serialNumber: 'SN-TEST-2', deviceModel: { name: 'Ventilation', deviceType: { name: 'CVE' } } },
    ],
  };
  w.secrets.add(w.state);
  w.secrets.add(w.refreshToken);
  w.secrets.add(w.email);
  w.secrets.add(w.password);
  w.secrets.add(encodeURIComponent(w.email));
  w.secrets.add(w.graphqlToken);
  w.secrets.add(API_KEY);
  w.secrets.add(Buffer.from(API_KEY, 'base64').toString('utf8'));

  w.issueJwt = () => {
    const jwt = makeJwt(sessionPayload({ state: w.state, refreshToken: w.refreshToken, expiresAt: w.expiresInMs === null ? null : w.now() + w.expiresInMs }),
      w.rotatedKey ? { privateKey: OTHER_KEYS.privateKey } : {});
    w.secrets.add(jwt);
    return jwt;
  };
  /** Whether a path asks `what` of one of the account's devices. */
  w.has = (pathname, what) => w.devices.some((d) => pathname === `/api/v2/devices/${d.deviceIdent}/${what}/`);
  w.credentials = () => ({ email: w.email, password: w.password });

  /** The B2C and SSO part of the fake; null when the request is not a login request. */
  w.login = (req, u) => {
    if (`${u.origin}${u.pathname}` === `${BETTY}/sso/initiate`) {
      w.loginCalls += 1;
      if (w.loginMode === 'initiate-503') return { status: 503, body: '' };
      if (u.searchParams.get('application_id') !== APP_ID || u.searchParams.get('redirect') !== `${PORTAL_ORIGIN}/`) {
        return { status: 400, body: 'bad request' };
      }
      return {
        status: 302,
        headers: {
          location: `${B2C}/climateforlifeportal.onmicrosoft.com/oauth2/v2.0/authorize?p=B2C_1_SignUpandSignIn&client_id=deef0a7b-0000-4000-8000-000000000000`
            + `&redirect_uri=${encodeURIComponent(SSO_CALLBACK)}&response_type=code&response_mode=form_post&scope=openid%20offline_access&state=s1&ui_locales=nl`,
          'set-cookie': [`rack.session.bb=${w.rackCookie}; path=/; secure; HttpOnly; SameSite=None; Partitioned`],
        },
        body: '',
      };
    }
    if (u.origin === B2C && u.pathname.endsWith('/oauth2/v2.0/authorize')) {
      if (w.loginMode === 'page-500') return { status: 500, body: '' };
      const base = w.signInPage || SIGNIN_PAGE;
      const page = w.loginMode === 'captcha'
        ? base.replace('"AttributeFields":[', '"AttributeFields":[{"IS_REQ":true,"IS_PASSWORD":false,"ID":"captchaControlChallengeCode"},')
        : base;
      return {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': [
            `x-ms-cpim-csrf=${w.csrfCookie}; domain=climateforlifeportal.b2clogin.com; path=/; SameSite=None; secure; HttpOnly`,
            'x-ms-cpim-trans=t1; domain=climateforlifeportal.b2clogin.com; path=/; SameSite=None; secure; HttpOnly',
          ],
        },
        body: page,
      };
    }
    if (u.origin === B2C && u.pathname === `${B2C_TENANT}/SelfAsserted`) {
      w.selfAssertedCalls += 1;
      const form = formBody(req.body);
      const raw = new URL(req.url).search;
      if (req.method !== 'POST' || req.headers['X-CSRF-TOKEN'] !== PAGE_CSRF || !cookieHas(req, 'x-ms-cpim-csrf', w.csrfCookie)
        || raw !== `?tx=${PAGE_TRANS_ID}&p=B2C_1_SignUpandSignIn` || form.request_type !== 'RESPONSE') {
        return { status: 400, body: JSON.stringify({ status: '400', message: 'bad request' }) };
      }
      if (w.loginMode === 'odd-answer') return { status: 200, body: '<html>maintenance</html>' };
      if (w.loginMode === 'locked') {
        return { status: 200, body: JSON.stringify({ status: '400', message: 'Your account is temporarily locked to prevent unauthorized use. Try again later.' }) };
      }
      if (w.loginMode === 'wrong-password' || form.logonIdentifier !== w.email || form.password !== w.password) {
        return { status: 200, body: fixtureText('b2c-selfasserted-wrong-password.json') };
      }
      w.selfAsserted = true;
      return { status: 200, body: fixtureText('b2c-selfasserted-ok.json') };
    }
    if (u.origin === B2C && u.pathname === `${B2C_TENANT}/api/CombinedSigninAndSignup/confirmed`) {
      if (!w.selfAsserted || u.searchParams.get('csrf_token') !== PAGE_CSRF || !cookieHas(req, 'x-ms-cpim-csrf', w.csrfCookie)) {
        return { status: 400, body: 'bad request' };
      }
      w.selfAsserted = false;
      if (w.loginMode === 'mfa') return { status: 200, body: fixtureText('b2c-mfa.html') };
      if (w.loginMode === 'terms') return { status: 200, body: fixtureText('b2c-mfa.html').replace(/Phonefactor-Verify/g, 'SelfAsserted') };
      if (w.loginMode === 'form-error') {
        const error = '<input type="hidden" name="error" value="access_denied" />'
          + '<input type="hidden" name="error_description" value="AADB2C90118: The user has forgotten their password." />';
        return { status: 200, body: FORM_POST.replace(/<input type="hidden" name="code"[^>]*>/, error) };
      }
      if (w.loginMode === 'redirect') return { status: 302, headers: { location: `${SSO_CALLBACK}?state=s1&code=${FORM_CODE}` }, body: '' };
      return { status: 200, headers: { 'content-type': 'text/html' }, body: FORM_POST };
    }
    if (`${u.origin}${u.pathname}` === SSO_CALLBACK) {
      if (w.loginMode === 'callback-400') return { status: 400, body: 'bad request' };
      const code = req.method === 'POST' ? formBody(req.body).code : u.searchParams.get('code');
      if (code !== FORM_CODE) return { status: 400, body: 'bad request' };
      return { status: 302, headers: { location: `${BETTY}/sso/return?ticket=t2` }, body: '' };
    }
    if (`${u.origin}${u.pathname}` === `${BETTY}/sso/return`) {
      if (!cookieHas(req, 'rack.session.bb', w.rackCookie)) return { status: 401, body: '' };
      if (w.loginMode === 'no-token') return { status: 302, headers: { location: `${PORTAL_ORIGIN}/?error=login_failed` }, body: '' };
      w.state = randomState();
      w.refreshToken = randomToken('rt');
      w.secrets.add(w.state);
      w.secrets.add(w.refreshToken);
      const jwt = w.loginMode === 'forged'
        ? makeJwt(sessionPayload({ state: w.state, refreshToken: w.refreshToken, expiresAt: w.expiresInMs === null ? null : w.now() + w.expiresInMs }), { privateKey: OTHER_KEYS.privateKey })
        : w.issueJwt();
      w.secrets.add(jwt);
      return { status: 302, headers: { location: `${PORTAL_ORIGIN}/?token=${jwt}` }, body: '' };
    }
    return null;
  };

  w.transport = async (req) => {
    w.calls.push(req);
    if (req.headers && req.headers.Authorization) w.secrets.add(req.headers.Authorization);
    const u = new URL(req.url);
    if (req.url === CONFIG_URL) {
      return { status: 200, headers: { 'content-type': 'text/html' }, body: JSON.stringify(portalConfig()) };
    }
    if (u.origin === PORTAL_ORIGIN) {
      w.portalHits.push(req.url);
      return { status: 200, body: '<html></html>' };
    }
    const login = w.login(req, u);
    if (login) return login;
    if (u.pathname === '/sso/session/validate') {
      w.renewCalls += 1;
      if (w.renewMode === 'error500') return { status: 500, body: 'server error' };
      if (w.renewMode === 'reject'
        || u.searchParams.get('refresh_token') !== w.refreshToken
        || u.searchParams.get('state') !== w.state) {
        return { status: 401, body: JSON.stringify({ error: 'invalid session' }) };
      }
      w.state = randomState();
      w.refreshToken = randomToken('rt');
      w.renewedStates.add(w.state);
      w.secrets.add(w.state);
      w.secrets.add(w.refreshToken);
      const jwt = w.issueJwt();
      return { status: 200, body: JSON.stringify(jwt) };
    }
    if (u.host === 'id-monitoring-api.azurewebsites.net') {
      if (w.force401 > 0) {
        w.force401 -= 1;
        return { status: 401, body: '' };
      }
      if (!hmacValid(req, API_KEY) || u.searchParams.get('state') !== w.state) return { status: 401, body: '' };
      if (w.refuseRenewed && w.renewedStates.has(w.state)) return { status: 401, body: '' };
      if (w.fail500) return { status: 500, body: '<html>error</html>' };
      if (w.htmlOk) return { status: 200, body: '<html>maintenance</html>' };
      if (req.method === 'POST' && u.pathname === '/api/v2/realtimemetrics/latestmetrics') {
        w.metricsCalls = (w.metricsCalls || 0) + 1;
        const json = structuredClone(w.metrics || fixture('latestmetrics.json'));
        if (w.freshMetrics) for (const entry of Object.values(json.results)) for (const m of entry.metrics) m.timeStamp = w.now() - 60 * 1000;
        return { status: 200, body: JSON.stringify(json).split(DEVICE_ID).join(w.deviceId) };
      }
      if (req.method === 'GET' && w.has(u.pathname, 'errornotifications')) {
        return { status: 200, body: JSON.stringify(w.errorLog || fixture('errornotifications.json')) };
      }
      if (req.method === 'GET' && w.has(u.pathname, 'report')) {
        w.reportCalls = (w.reportCalls || 0) + 1;
        return { status: 200, body: JSON.stringify(w.report || fixture('report-day.json')).split(DEVICE_ID).join(w.deviceId) };
      }
      return { status: 404, body: '' };
    }
    if (u.pathname === '/api/mon-portal/user/address') {
      if (req.headers.state !== w.state || req.headers['application-id'] !== APP_ID) return { status: 401, body: '' };
      return { status: 200, body: JSON.stringify({ addresses: [{ id: 101 }] }) };
    }
    if (req.url.startsWith('https://graphql.example.invalid/auth')) {
      if (req.headers.state !== w.state) return { status: 401, body: '' };
      return { status: 200, body: JSON.stringify({ jwt: { jwtToken: w.graphqlToken, accessExpiresAt: w.now() + 3600e3 } }) };
    }
    if (req.url === 'https://graphql.example.invalid/graphql') {
      if (req.headers.Authorization !== `Bearer ${w.graphqlToken}`) return { status: 401, body: '' };
      return {
        status: 200,
        body: JSON.stringify({ data: { allAddress: { results: [{ id: 101, devices: w.devices }] } } }),
      };
    }
    return { status: 404, body: '' };
  };
  return w;
}

/** The saved latestmetrics answer with some values replaced, by metric name. */
function metricsJson(overrides = {}) {
  const json = fixture('latestmetrics.json');
  for (const m of json.results[DEVICE_ID].metrics) {
    if (m.name in overrides) m.value = overrides[m.name];
  }
  return json;
}

/**
 * A fake https.request: `serve({ req, respond })` runs when the request is
 * sent; `respond(status)` returns a response that emits what the test pushes.
 */
function fakeHttps(serve) {
  const sent = [];
  const request = (url, options, onResponse) => {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = (err) => {
      if (req.destroyed) return;
      req.destroyed = true;
      if (err) process.nextTick(() => req.emit('error', err));
    };
    req.write = () => {};
    req.end = () => {
      sent.push({ url: String(url), options });
      serve({
        req,
        respond: (status) => {
          const res = new EventEmitter();
          res.statusCode = status;
          res.headers = {};
          onResponse(res);
          return res;
        },
      });
    };
    return req;
  };
  return { request, sent };
}

/**
 * A heat pump's SDK side for a WpuController run by an AppCore: capabilities,
 * store and settings in memory; `settingsWrites` lists each setSettings call.
 */
function deviceAdapter({
  timers, log, store = new Map(), settings = {},
}) {
  const settingsWrites = [];
  const caps = new Map(CAPABILITIES.map((c) => [c, null]));
  const status = { available: true, message: null, warning: null };
  const triggers = [];
  return {
    caps,
    store,
    settings,
    settingsWrites,
    status,
    triggers,
    adapter: {
      deviceId: DEVICE_ID,
      getSettings: () => settings,
      setSettings: async (values) => {
        settingsWrites.push(structuredClone(values));
        Object.assign(settings, values);
      },
      getCapabilities: () => [...caps.keys()],
      hasCapability: (c) => caps.has(c),
      addCapability: async (c) => caps.set(c, null),
      removeCapability: async (c) => caps.delete(c),
      getCapabilityValue: (c) => (caps.has(c) ? caps.get(c) : null),
      setCapabilityValue: async (c, v) => caps.set(c, v),
      getStoreValue: (k) => (store.has(k) ? structuredClone(store.get(k)) : null),
      setStoreValue: async (k, v) => store.set(k, structuredClone(v)),
      setAvailable: async () => Object.assign(status, { available: true, message: null }),
      setUnavailable: async (message) => Object.assign(status, { available: false, message }),
      setWarning: async (message) => Object.assign(status, { warning: message }),
      unsetWarning: async () => Object.assign(status, { warning: null }),
      trigger: async (card, tokens, state) => triggers.push({ card, tokens, state }),
      t: (k) => `t:${k}`,
      language: () => 'en',
      timeZone: () => TZ,
      log,
      timers,
    },
  };
}

/**
 * A WpuController on fakes, at 2026-12-14 12:00 in Brussels unless `now` is
 * given. `from: h` restarts h's heat pump: the same capability values and
 * store, a new controller whose memory starts empty.
 */
function harness({
  settings = {}, now, capabilities = CAPABILITIES, from = null, problems,
} = {}) {
  let clock = now || (from ? from.now() : zonedTimeToUtc({
    year: 2026, month: 12, day: 14, hour: 12,
  }, TZ));
  const caps = from ? from.caps : new Map(capabilities.map((c) => [c, null]));
  const store = from ? from.store : deviceStore();
  const triggers = [];
  const logs = [];
  const settingsWrites = [];
  const status = { available: true, message: null, warning: null };
  const client = {
    metrics: metricsJson(),
    faults: fixture('errornotifications.json'),
    fail: null,
    async latestMetrics() {
      if (this.fail) throw this.fail;
      return structuredClone(this.metrics);
    },
    async errorNotifications() {
      if (this.fail) throw this.fail;
      return structuredClone(this.faults);
    },
  };
  let expired = false;
  const adapter = {
    deviceId: DEVICE_ID,
    getSettings: () => settings,
    setSettings: async (values) => {
      settingsWrites.push(structuredClone(values));
      Object.assign(settings, values);
    },
    getCapabilities: () => [...caps.keys()],
    hasCapability: (c) => caps.has(c),
    addCapability: async (c) => caps.set(c, null),
    removeCapability: async (c) => caps.delete(c),
    getCapabilityValue: (c) => (caps.has(c) ? caps.get(c) : null),
    setCapabilityValue: async (c, v) => caps.set(c, v),
    getStoreValue: (k) => (store.raw.has(k) ? structuredClone(store.raw.get(k)) : null),
    setStoreValue: async (k, v) => store.raw.set(k, structuredClone(v)),
    setAvailable: async () => Object.assign(status, { available: true, message: null }),
    setUnavailable: async (message) => Object.assign(status, { available: false, message }),
    setWarning: async (message) => Object.assign(status, { warning: message }),
    unsetWarning: async () => Object.assign(status, { warning: null }),
    trigger: async (card, tokens, state) => triggers.push({ card, tokens, state }),
    t: (k) => `t:${k}`,
    timeZone: () => TZ,
    log: (...a) => logs.push(a.join(' ')),
    timers: manualTimers(),
  };
  const controller = new WpuController({
    adapter, client, isLoginExpired: () => expired, now: () => clock, ...(problems ? { problems } : {}),
  });
  return {
    controller,
    client,
    /** What the app's shared metrics poll does for this device. */
    poll: async () => {
      let json;
      try {
        json = await client.latestMetrics([DEVICE_ID]);
      } catch (err) {
        await controller.onMetricsError(err);
        throw err;
      }
      await controller.onMetrics(json);
    },
    caps,
    store,
    triggers,
    logs,
    settingsWrites,
    status,
    adapter,
    now: () => clock,
    setNow: (ms) => {
      clock = ms;
    },
    expire: () => {
      expired = true;
    },
    cards: () => triggers.map((t) => t.card),
  };
}

module.exports = {
  deviceAdapter,
  fakeHttps,
  DEVICE_ID,
  APP_ID,
  API_KEY,
  TZ,
  CONFIG_URL,
  PORTAL_ORIGIN,
  fixture,
  fixtureText,
  makeJwt,
  sessionPayload,
  portalConfig,
  memoryStore,
  manualTimers,
  clockTimers,
  reportOf,
  randomToken,
  randomState,
  hmacValid,
  ithoWorld,
  metricsJson,
  harness,
};
