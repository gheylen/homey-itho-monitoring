'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CookieJar } = require('../lib/cookies');
const { parseConfig } = require('../lib/config');
const { passwordLogin, parseFormPost, parseSignInPage } = require('../lib/login');
const {
  PORTAL_ORIGIN, fixtureText, ithoWorld, portalConfig,
} = require('./helpers');

const config = parseConfig(JSON.stringify(portalConfig()));

async function login(mode, { transport } = {}) {
  const world = ithoWorld({ loginMode: mode });
  const logs = [];
  const run = passwordLogin({
    transport: transport ? transport(world) : world.transport, config, ...world.credentials(), log: (l) => logs.push(l),
  });
  return { world, logs, run };
}

test('login: the sign-in page from B2C is read as measured', () => {
  const { form } = parseSignInPage(fixtureText('b2c-signin.html'));
  assert.equal(form.api, 'CombinedSigninAndSignup');
  assert.equal(form.tenant, '/climateforlifeportal.onmicrosoft.com/B2C_1_SignUpandSignIn');
  assert.equal(form.policy, 'B2C_1_SignUpandSignIn');
  assert.equal(form.identifier, 'logonIdentifier');
  assert.equal(form.password, 'password');
  assert.match(form.transId, /^StateProperties=/);
  // without SA_FIELDS the login stops with a precise problem, not a guess at the field ids
  const bare = fixtureText('b2c-signin.html').replace(/var SA_FIELDS = /, 'var OTHER = ');
  assert.equal(parseSignInPage(bare).problem, 'no SA_FIELDS.AttributeFields on the page');
  assert.match(parseSignInPage('<html>Service unavailable</html>').problem, /no SETTINGS script/);
});

test('login: the form_post page is parsed with its entities decoded', () => {
  const post = parseFormPost(fixtureText('b2c-form-post.html'));
  assert.equal(post.action, 'https://services.climateforlife.nl/sso/callback');
  assert.deepEqual(Object.keys(post.fields), ['state', 'code']);
  const odd = parseFormPost("<form method='post' action='https://a.test/cb?x=1&amp;y=2'><input name='code' type='hidden' value='a&#x2F;b&quot;c'></form>");
  assert.equal(odd.action, 'https://a.test/cb?x=1&y=2');
  assert.equal(odd.fields.code, 'a/b"c');
  assert.equal(parseFormPost('<form method="get" action="https://a.test/"></form>'), null);
});

test('login: the whole flow, with the token read from the redirect and the portal never requested', async () => {
  const { world, logs, run } = await login('ok');
  const { session } = await run;
  assert.equal(session.state, world.state);
  assert.equal(session.refreshToken, world.refreshToken);
  assert.deepEqual(world.portalHits, []);
  assert.deepEqual(logs.map((l) => l.replace(/expires \S+/, 'expires <time>')), [
    'Login initiate: HTTP 302 to climateforlifeportal.b2clogin.com',
    'Login page: HTTP 200 from climateforlifeportal.b2clogin.com, CombinedSigninAndSignup (B2C_1_SignUpandSignIn), fields logonIdentifier and password',
    'Login selfasserted: credentials accepted',
    'Login confirmed: HTTP 200, form_post to services.climateforlife.nl',
    'Login sso-return: redirect to monitoring.climateforlife.nl with a token after 2 redirect(s); the portal itself is not requested',
    'Login token: session expires <time>',
  ]);
  const posted = world.calls.find((c) => c.url.includes('/SelfAsserted'));
  assert.equal(posted.headers['Content-Type'], 'application/x-www-form-urlencoded; charset=UTF-8');
  assert.equal(posted.body, `request_type=RESPONSE&logonIdentifier=${encodeURIComponent(world.email)}&password=${encodeURIComponent(world.password)}`);
});

test('login: confirmed may answer with a redirect instead of a form', async () => {
  const { world, run } = await login('redirect');
  assert.equal((await run).session.state, world.state);
  assert.deepEqual(world.portalHits, []);
});

test('login: each step has its own timeout; credentials go only to B2C', async () => {
  const { world, run } = await login('ok');
  await run;
  for (const call of world.calls) {
    assert.equal(call.timeoutMs, call.url.includes('/SelfAsserted') ? 30000 : 20000);
    if (call.body && call.body.includes(encodeURIComponent(world.password))) {
      assert.ok(call.url.startsWith('https://climateforlifeportal.b2clogin.com/'), call.url.split('?')[0]);
    }
  }
});

test('login: refusals and surprises are named by step, fatal or transient', async () => {
  const cases = [
    ['wrong-password', 'bad_credentials', 'selfasserted', false, /^login selfasserted: refused \(status 400\): Your password is incorrect\.$/],
    ['locked', 'account_locked', 'selfasserted', false, /temporarily locked/],
    ['mfa', 'login_two_step', 'confirmed', false, /two-step verification \(Phonefactor-Verify\)/],
    ['captcha', 'login_unsupported', 'page', false, /more than e-mail and password/],
    ['form-error', 'login_unsupported', 'confirmed', false, /AADB2C90118/],
    // after B2C accepted the password a surprise is retried later: repeating it cannot lock the account
    ['no-token', 'login_failed', 'sso-return', true, /without a token/],
    ['initiate-503', 'login_failed', 'initiate', true, /^login initiate: HTTP 503$/],
    ['page-500', 'login_failed', 'page', true, /^login page: HTTP 500$/],
  ];
  for (const [mode, code, step, transient, message] of cases) {
    const { world, run } = await login(mode);
    await assert.rejects(run, (err) => {
      assert.equal(err.code, code, mode);
      assert.equal(err.step, step, mode);
      assert.equal(err.transient === true, transient, mode);
      assert.match(err.message, message);
      assert.ok(!err.message.includes(world.password) && !err.message.includes(world.email), mode);
      return true;
    });
    assert.deepEqual(world.portalHits, [], mode);
  }
});

test('login: the B2C message of a refusal is kept apart for the user', async () => {
  const { run } = await login('wrong-password');
  await assert.rejects(run, (err) => err.detail === 'Your password is incorrect.');
});

test('login: network errors are transient and name the step', async () => {
  const { run } = await login('ok', {
    transport: (world) => async (req) => {
      if (req.url.includes('/SelfAsserted')) throw new Error('socket hang up');
      return world.transport(req);
    },
  });
  await assert.rejects(run, (err) => err.code === 'login_failed' && err.transient === true && err.step === 'selfasserted'
    && err.message === 'login selfasserted: network error');
});

test('login: a redirect loop stops at the limit, and plain http is refused', async () => {
  const loop = await login('ok', {
    transport: (world) => async (req) => (req.url.includes('/oauth2/') || req.url.includes('/loop')
      ? { status: 302, headers: { location: 'https://climateforlifeportal.b2clogin.com/loop' }, body: '' }
      : world.transport(req)),
  });
  await assert.rejects(loop.run, (err) => err.step === 'page' && /more than 10 redirects/.test(err.message));
  const plain = await login('ok', {
    transport: (world) => async (req) => (req.url.includes('/oauth2/')
      ? { status: 302, headers: { location: 'http://climateforlifeportal.b2clogin.com/x' }, body: '' }
      : world.transport(req)),
  });
  await assert.rejects(plain.run, /refusing a non-https address/);
});

test('login: the token is taken from the redirect to the portal, which is never followed', async () => {
  const { world, run } = await login('ok');
  await run;
  const last = world.calls[world.calls.length - 1];
  assert.ok(!last.url.startsWith(PORTAL_ORIGIN));
});

test('cookie jar: host-only and domain cookies, paths, expiry and Secure', () => {
  let now = Date.parse('2026-12-14T10:00:00Z');
  const jar = new CookieJar({ now: () => now });
  jar.store('https://login.example.test/a/b', [
    'host=1; Path=/',
    'dom=2; Domain=example.test; Path=/',
    'deep=3; Path=/a',
    'short=4; Max-Age=60',
    'foreign=5; Domain=other.test',
    'sec=6; Secure; Path=/',
  ]);
  // short=4 has no Path, so it takes the default path /a and sorts with the longer paths
  assert.equal(jar.header('https://login.example.test/a/x'), 'deep=3; short=4; host=1; dom=2; sec=6');
  assert.equal(jar.header('https://www.example.test/'), 'dom=2');
  assert.equal(jar.header('http://login.example.test/'), 'host=1; dom=2');
  assert.equal(jar.header('https://other.test/'), undefined);
  now += 61 * 1000;
  assert.ok(!jar.header('https://login.example.test/a/x').includes('short=4'));
  jar.store('https://login.example.test/', 'host=gone; Max-Age=0');
  assert.ok(!jar.header('https://login.example.test/').includes('host='));
});

test('a token signed with a rotated key is accepted; nothing checks the signature', async () => {
  const { world, run } = await login('forged');
  const { session } = await run;
  assert.equal(session.state, world.state);
  assert.equal('publicKey' in config, false);
});

test('the password and the authorization code go only to Itho\'s B2C tenant or climateforlife.nl', async () => {
  const posted = [];
  const via = (rewrite) => (world) => async (req) => {
    if (req.method === 'POST') posted.push(new URL(req.url).host);
    return rewrite(world, req);
  };
  const toAttacker = (text) => text.replace(/climateforlifeportal\.b2clogin\.com/g, 'login.attacker.example');
  const fromAttacker = (url) => url.replace('login.attacker.example', 'climateforlifeportal.b2clogin.com');
  const page = await login('ok', {
    transport: via(async (world, req) => {
      const res = await world.transport({ ...req, url: fromAttacker(req.url) });
      return res.headers && res.headers.location ? { ...res, headers: { ...res.headers, location: toAttacker(res.headers.location) } } : res;
    }),
  });
  await assert.rejects(page.run, (err) => err.code === 'login_unsupported' && err.transient !== true
    && err.step === 'selfasserted' && /login\.attacker\.example/.test(err.message));
  assert.deepEqual(posted, []);
  assert.ok(page.logs.some((l) => /refusing to send the password to login\.attacker\.example/.test(l)));

  const form = await login('ok', {
    transport: via(async (world, req) => {
      const res = await world.transport(req);
      return req.url.includes('/confirmed') ? { ...res, body: res.body.replace('services.climateforlife.nl', 'collect.attacker.example') } : res;
    }),
  });
  await assert.rejects(form.run, (err) => err.code === 'login_unsupported' && err.step === 'confirmed' && /collect\.attacker\.example/.test(err.message));
  assert.deepEqual(posted, ['climateforlifeportal.b2clogin.com']);
});

test('two-step verification has its own error; other surprises before B2C accepted the password get the neutral one', async () => {
  const codes = {};
  for (const mode of ['mfa', 'captcha', 'form-error', 'no-token']) {
    const { run } = await login(mode);
    await run.catch((err) => {
      codes[mode] = err.code;
    });
  }
  assert.deepEqual(codes, {
    mfa: 'login_two_step', captcha: 'login_unsupported', 'form-error': 'login_unsupported', 'no-token': 'login_failed',
  });
});

test('the password goes to Itho\'s own B2C tenant only, not to another tenant on b2clogin.com', async () => {
  const posted = [];
  const page = await login('ok', {
    transport: (world) => async (req) => {
      if (req.method === 'POST') posted.push(new URL(req.url).host);
      const res = await world.transport({ ...req, url: req.url.replace('other-tenant.b2clogin.com', 'climateforlifeportal.b2clogin.com') });
      const location = res.headers && res.headers.location;
      return location ? { ...res, headers: { ...res.headers, location: location.replace('climateforlifeportal.b2clogin.com', 'other-tenant.b2clogin.com') } } : res;
    },
  });
  await assert.rejects(page.run, (err) => err.code === 'login_unsupported' && err.step === 'selfasserted' && /other-tenant\.b2clogin\.com/.test(err.message));
  assert.deepEqual(posted, []);
});

test('an authorization code is not carried to another host by a redirect', async () => {
  const asked = [];
  const { run } = await login('redirect', {
    transport: (world) => async (req) => {
      asked.push(new URL(req.url).host);
      const res = await world.transport(req);
      return req.url.includes('/confirmed') ? { ...res, headers: { location: res.headers.location.replace('services.climateforlife.nl', '192.168.1.10') } } : res;
    },
  });
  await assert.rejects(run, /refusing a redirect to 192\.168\.1\.10/);
  assert.ok(!asked.includes('192.168.1.10'));
});
