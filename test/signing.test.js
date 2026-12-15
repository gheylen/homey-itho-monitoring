'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bodyHash, signingMessage, hmacAuthorization } = require('../lib/signing');
const { withQuery } = require('../lib/http');
const { fixture } = require('./helpers');

const v = fixture('signing-vector.json');

test('signing vector: body hash', () => {
  assert.equal(bodyHash(v.body), v.body_md5_b64);
  assert.equal(bodyHash(undefined), '');
  assert.equal(bodyHash(''), '');
});

test('signing vector: message', () => {
  assert.equal(signingMessage({
    appId: v.app_id,
    method: v.method,
    url: v.url,
    timestamp: v.timestamp,
    nonce: v.nonce,
    hash: v.body_md5_b64,
    state: v.state,
  }), v.message);
});

test('signing vector: Authorization header reproduced exactly', () => {
  const authorization = hmacAuthorization({
    apiKeyB64: v.api_key_b64,
    appId: v.app_id,
    state: v.state,
    method: v.method,
    url: v.url,
    body: v.body,
    timestamp: v.timestamp,
    nonce: v.nonce,
  });
  assert.equal(authorization, v.authorization);
});

test('state is appended with ? or &', () => {
  const base = 'https://id-monitoring-api.azurewebsites.net/api/v2/realtimemetrics/latestmetrics';
  assert.equal(withQuery(base, { state: v.state }), v.url);
  assert.equal(
    withQuery('https://x.invalid/a/?start=0&take=5', { state: 'abc' }),
    'https://x.invalid/a/?start=0&take=5&state=abc',
  );
});
