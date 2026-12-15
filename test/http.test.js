'use strict';

/*
 * The HTTPS transport (lib/http.js) over a fake https.request: the size cap,
 * the idle and total timeouts, https only, and request descriptions that
 * never carry a heat pump's id.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { httpsTransport } = require('../lib/http');
const { fakeHttps } = require('./helpers');

const DEVICE_URL = 'https://api.example.test/api/v2/devices/00000000-0000-4000-8000-000000000001/errornotifications/?state=s3cr3t';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

test('only https requests are sent', async () => {
  const fake = fakeHttps(() => assert.fail('nothing is sent'));
  const transport = httpsTransport({ request: fake.request });
  await assert.rejects(transport({ method: 'GET', url: 'http://api.example.test/x' }), { code: 'network_error', message: 'Only https requests are allowed' });
  assert.equal(fake.sent.length, 0);
});

test('an answer larger than the cap is cut off and fails', async () => {
  const fake = fakeHttps(({ respond }) => {
    const res = respond(200);
    for (let i = 0; i < 5; i += 1) res.emit('data', Buffer.alloc(400));
    res.emit('end');
  });
  const transport = httpsTransport({ request: fake.request });
  await assert.rejects(transport({ method: 'GET', url: 'https://api.example.test/x', maxBytes: 1000 }), (err) => err.code === 'bad_response'
    && /Response too large/.test(err.message));
});

test('a connection that goes quiet fails on the idle timeout', async () => {
  const fake = fakeHttps(({ req }) => req.emit('timeout'));
  const transport = httpsTransport({ request: fake.request, timeoutMs: 1234 });
  await assert.rejects(transport({ method: 'GET', url: 'https://api.example.test/x' }), (err) => err.code === 'network_error'
    && err.transient && /^Timeout on GET api.example.test\/x$/.test(err.message));
  assert.equal(fake.sent[0].options.timeout, 1234);
});

test('a server that trickles its answer is cut off at the total deadline, and the socket is destroyed', async () => {
  let trickle;
  let request;
  const fake = fakeHttps(({ req, respond }) => {
    request = req;
    const res = respond(200);
    // a byte every 5 ms keeps the idle timeout from ever firing
    // eslint-disable-next-line homey-app/global-timers -- a test, not the app
    trickle = setInterval(() => (req.destroyed ? clearInterval(trickle) : res.emit('data', Buffer.from('x'))), 5);
  });
  const transport = httpsTransport({ request: fake.request });
  // the test's own limit, so a transport without a deadline fails here instead of hanging
  let limit;
  const tooLong = new Promise((resolve, reject) => {
    // eslint-disable-next-line homey-app/global-timers -- a test, not the app
    limit = setTimeout(() => reject(new Error('no deadline: still trickling after 1 s')), 1000);
  });
  try {
    await assert.rejects(Promise.race([transport({ method: 'GET', url: 'https://api.example.test/x', deadlineMs: 60 }), tooLong]),
      (err) => err.code === 'network_error' && err.transient && /^No complete answer within 0.06 s on GET api.example.test\/x$/.test(err.message));
  } finally {
    clearTimeout(limit);
    clearInterval(trickle);
  }
  assert.equal(request.destroyed, true);
});

test('every request has a total deadline by default', async () => {
  const fake = fakeHttps(() => {});
  const timers = [];
  const transport = httpsTransport({
    request: fake.request,
    timers: { setTimeout: (fn, ms) => timers.push({ fn, ms }) && timers.length, clearTimeout: () => {} },
  });
  const pending = transport({ method: 'GET', url: 'https://api.example.test/x' });
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms > 0 && timers[0].ms <= 5 * 60 * 1000, `${timers[0].ms} ms`);
  timers[0].fn();
  await assert.rejects(pending, { code: 'network_error' });
});

test('an error names the request by method, host and path, with a heat pump\'s id replaced by {id} and no query', async () => {
  const fake = fakeHttps(({ req }) => req.emit('error', Object.assign(new Error(`connect ECONNRESET ${DEVICE_URL}`), { code: 'ECONNRESET' })));
  const transport = httpsTransport({ request: fake.request });
  await assert.rejects(transport({ method: 'GET', url: DEVICE_URL }), (err) => {
    assert.equal(err.message, 'Network error on GET api.example.test/api/v2/devices/{id}/errornotifications/: ECONNRESET');
    assert.doesNotMatch(err.message, UUID_RE);
    return true;
  });
});
