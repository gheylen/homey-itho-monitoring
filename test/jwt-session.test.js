'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeJwt, extractJwt, looksLikeJwt } = require('../lib/jwt');
const { renewDueAt, sessionFromJwt } = require('../lib/session');
const { APP_ID, makeJwt, sessionPayload } = require('./helpers');

const STATE = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const RT = 'refresh-token-test-0123456789';
const EXPIRES = Date.parse('2026-12-14T12:00:00Z');
const token = makeJwt(sessionPayload({ state: STATE, refreshToken: RT, expiresAt: EXPIRES }));

test('JWT payload decoding', () => {
  const { header, payload } = decodeJwt(token);
  assert.equal(header.alg, 'RS256');
  assert.equal(payload.session.state, STATE);
  assert.equal(payload.session.refresh_token, RT);
  assert.equal(payload.session.application_id, APP_ID);
  assert.equal(payload.user.role, 'resident');
});

test('JWT decoding errors are generic and never quote the token', () => {
  for (const bad of ['abc.def.ghi', 'eyJub3QganNvbg.eyJ4IjoxfQ.sig', 'not a token']) {
    assert.throws(() => decodeJwt(bad), (err) => err.code === 'bad_response' && !err.message.includes(bad.slice(0, 6)));
  }
});

test('a renewal answer is the token as a JSON string, as Itho sends it; no other shape is guessed', () => {
  assert.equal(extractJwt(JSON.stringify(token)), token);
  assert.equal(extractJwt(`  ${JSON.stringify(token)}\n`), token);
  assert.equal(extractJwt(token), null, 'a bare token was never seen');
  assert.equal(extractJwt(JSON.stringify({ token })), null);
  assert.equal(extractJwt(JSON.stringify({ jwt: token })), null);
  assert.equal(extractJwt('<html>error</html>'), null);
  assert.equal(extractJwt('"hello"'), null);
  assert.ok(looksLikeJwt(token));
});

test('session from the login token: state, refresh token, app id, expiry; no user data', () => {
  const session = sessionFromJwt(token);
  assert.deepEqual(session, {
    state: STATE, refreshToken: RT, appId: APP_ID, expiresAt: EXPIRES,
  });
  assert.throws(() => sessionFromJwt(makeJwt({ user: { role: 'resident' } })), { code: 'bad_response' });
});

test('the expiry is the JWT exp, whatever expires_at says; without exp it is unknown', () => {
  const exp = Date.parse('2026-12-14T13:00:00Z');
  const t = makeJwt({ session: { state: STATE, expires_at: '2026-12-14T13:00:00' }, exp: exp / 1000 });
  assert.equal(sessionFromJwt(t).expiresAt, exp);
  const s = sessionFromJwt(makeJwt({ session: { state: STATE, expires_at: '2026-12-14T13:00:00' } }));
  assert.equal(s.expiresAt, null);
  assert.equal(s.refreshToken, null);
});

test('renewal is due 10 minutes before the expiry, or 30 minutes after the session came when the expiry is unknown', () => {
  assert.equal(renewDueAt({ expiresAt: EXPIRES }), EXPIRES - 10 * 60 * 1000);
  assert.equal(renewDueAt({ expiresAt: null, obtainedAt: EXPIRES }), EXPIRES + 30 * 60 * 1000);
});
