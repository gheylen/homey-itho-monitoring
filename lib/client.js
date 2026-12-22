'use strict';

const crypto = require('crypto');
const {
  API, DISCOVERY, LOG_TYPE, fill,
} = require('./contract');
const { CODES, IthoError } = require('./errors');
const { parseJsonBody, withQuery } = require('./http');
const { NO_PROBLEMS, problem } = require('./problems');
const { hmacAuthorization } = require('./signing');

const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A one-year report answer is large and slow: a week of 62 series is about
 * 100 KB (some 14 bytes a point), so a year is about 5 MB. Other calls keep
 * the transport defaults.
 */
const REPORT_REQUEST_OPTIONS = Object.freeze({ timeoutMs: 180 * 1000, deadlineMs: 300 * 1000, maxBytes: 16 * 1024 * 1024 });

/** Refresh config.php on a 401 when the stored copy is older than this (the api key may have rotated). */
const CONFIG_RECHECK_ON_401_MS = 10 * 60 * 1000;

/**
 * Every monitoring API path this app can request, from lib/contract.js. The
 * app is read-only: no other path is ever built, and test/readonly.test.js
 * greps the source for the portal's write and live-stream endpoints.
 */
const READ_ONLY_PATHS = Object.freeze({
  latestMetrics: () => API.paths.latestMetrics,
  errorNotifications: (id) => fill(API.paths.errorNotifications, { id }),
  report: (id, start, take, logTypeId) => fill(API.paths.report, {
    id, start, take, logTypeId,
  }),
});

/** The longest model name, type or serial number kept from the device query. */
const DETAIL_MAX = 40;
/** The feature each path serves: a 404 there is a problem of that area, named by the path without ids. */
const PATH_AREAS = Object.freeze({ latestMetrics: 'live', errorNotifications: 'faults', report: 'history' });

function pathLabel(name) {
  return API.paths[name].split('?')[0];
}

function assertDeviceId(deviceId) {
  if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId)) {
    throw new IthoError(CODES.BAD_RESPONSE, 'invalid device id');
  }
}

function graphqlDevicesQuery(addressId) {
  return fill(DISCOVERY.devicesQuery, { addressId });
}

/** A text from the device query, on one line and at most DETAIL_MAX long; '' for anything else. */
function detail(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, DETAIL_MAX) : '';
}

class IthoClient {
  /**
   * @param {object} o
   * @param {Function} o.transport see lib/http.js
   * @param {import('./config').ConfigManager} o.config
   * @param {import('./auth').SessionManager} o.sessions
   */
  constructor({
    transport, config, sessions, log = () => {}, now = Date.now, randomUUID = () => crypto.randomUUID(), problems = NO_PROBLEMS,
    isRemoved = () => false,
  }) {
    this.isRemoved = isRemoved;
    this.transport = transport;
    this.problems = problems;
    this.config = config;
    this.sessions = sessions;
    this.log = log;
    this.now = now;
    this.randomUUID = randomUUID;
    this._reports = Promise.resolve();
  }

  /** A heat pump deleted while its request ran has no problems any more. */
  _seen(scope, area, what) {
    if (!this.isRemoved(scope)) this.problems.seen(scope, area, what);
  }

  _send(config, session, method, path, body, options = {}) {
    const url = withQuery(`${config.monitoringBaseUrl}${API.prefix}${path}`, { [API.stateParam]: session.state });
    const timestamp = Math.floor(this.now() / 1000);
    const nonce = this.randomUUID();
    const authorization = hmacAuthorization({
      apiKeyB64: config.apiKey,
      appId: session.appId || config.clientId,
      state: session.state,
      method,
      url,
      body,
      timestamp,
      nonce,
    });
    return this.transport({
      method,
      url,
      headers: { Authorization: authorization, 'Content-Type': 'application/json', Accept: 'application/json' },
      body,
      ...options,
    });
  }

  /**
   * A signed monitoring API call. A 401 gets one retry: with config.php
   * fetched again when it is over 10 minutes old, and a new session (lib/auth.js
   * afterRefusal: a full login for a session from a renewal, else a renewal).
   * A second 401 is thrown, and the caller's poll backs off; it counts as
   * Itho refusing the app only for a session from a full login. An HTTP 404
   * is a data problem of `scope`: the heat pump asked about, or 'app' for a
   * request about all of them.
   */
  async _signed(method, name, path, label, payload, options = {}, scope = 'app') {
    let config = await this.config.ensure();
    let session = await this.sessions.ensureFresh();
    const body = payload === undefined ? undefined : JSON.stringify(payload);

    let res = await this._send(config, session, method, path, body, options);
    if (res.status === 401) {
      this.log(`${label}: HTTP 401; ${session.origin === 'renewal' ? 'logging in again' : 'renewing the session'} and trying once more`);
      if (this.config.ageMs() > CONFIG_RECHECK_ON_401_MS) config = await this.config.refresh({ force: true });
      session = await this.sessions.afterRefusal(session);
      res = await this._send(config, session, method, path, body, options);
    }
    if (res.status === 401) {
      if (session.origin === 'renewal') throw new IthoError(CODES.HTTP, `${label}: HTTP 401 on a renewed session`, { status: 401, transient: true });
      this.sessions.refusedAfterLogin(session, name);
      throw new IthoError(CODES.AUTH_REJECTED, `${label}: HTTP 401 on a session from a fresh login: refused by Itho`, { status: 401, transient: true });
    }
    const area = PATH_AREAS[name];
    const notFound = problem('not_found', { path: pathLabel(name) });
    if (res.status === 404) {
      this._seen(scope, area, notFound);
      throw new IthoError(CODES.HTTP, `${label}: HTTP 404`, { status: 404, transient: true });
    }
    if (res.status < 200 || res.status >= 300) {
      throw new IthoError(CODES.HTTP, `${label}: HTTP ${res.status}`, { status: res.status, transient: true });
    }
    // only the 404 is the client's to end: a heat pump checks its answers itself (lib/wpu.js)
    this.problems.over(scope, area, notFound);
    // only JSON is Itho answering: an HTML page with HTTP 200 (maintenance, a login page) proves no session
    const json = parseJsonBody(res.body, label);
    this.sessions.accepted(name);
    return json;
  }

  /** POST v2/realtimemetrics/latestmetrics for one or more devices in one call → `{ results: { <id>: { metrics: [...] } } }` */
  latestMetrics(deviceIds) {
    const ids = [].concat(deviceIds);
    if (ids.length === 0) throw new IthoError(CODES.BAD_RESPONSE, 'no device ids');
    ids.forEach(assertDeviceId);
    return this._signed('POST', 'latestMetrics', READ_ONLY_PATHS.latestMetrics(), 'latestmetrics', { [API.deviceIdList]: ids });
  }

  /** GET v2/devices/<id>/errornotifications/ → `[{ code, description, timeStamps }]` */
  errorNotifications(deviceId) {
    assertDeviceId(deviceId);
    return this._signed('GET', 'errorNotifications', READ_ONLY_PATHS.errorNotifications(deviceId), 'errornotifications', undefined, {}, deviceId);
  }

  /**
   * GET v2/devices/<id>/report/ (history; decode with lib/report.js). `start` is epoch ms or 0;
   * `logTypeId` is the aggregate per point (LOG_TYPE: 2 = Avg, as the portal asks, or 3 = Max).
   * Answers are large, so report requests run one at a time, across all devices.
   */
  report(deviceId, { start = 0, takeMinutes = 1440, logTypeId = LOG_TYPE.AVG } = {}) {
    assertDeviceId(deviceId);
    if (!Number.isInteger(start) || start < 0 || !Number.isInteger(takeMinutes) || takeMinutes <= 0
      || ![LOG_TYPE.AVG, LOG_TYPE.MAX].includes(logTypeId)) {
      throw new IthoError(CODES.BAD_RESPONSE, 'invalid report request');
    }
    const run = this._reports.then(() => this._signed(
      'GET', 'report', READ_ONLY_PATHS.report(deviceId, start, takeMinutes, logTypeId), 'report', undefined, REPORT_REQUEST_OPTIONS, deviceId,
    ));
    // the chain only queues the next report; this request's caller gets its error from `run`
    this._reports = run.catch(() => {});
    return run;
  }

  async _portalGet(url, headers, label) {
    let res;
    try {
      res = await this.transport({ method: 'GET', url, headers });
    } catch (err) {
      throw new IthoError(CODES.NETWORK, `${label}: ${err instanceof IthoError ? err.message : 'network error'}`, { transient: true });
    }
    return this._portalResult(res, label);
  }

  _portalResult(res, label) {
    if (res.status === 401 || res.status === 403) {
      throw new IthoError(CODES.AUTH_REJECTED, `${label}: HTTP ${res.status}`, { status: res.status });
    }
    if (res.status < 200 || res.status >= 300) {
      throw new IthoError(CODES.HTTP, `${label}: HTTP ${res.status}`, { status: res.status, transient: true });
    }
    return parseJsonBody(res.body, label);
  }

  /**
   * The WPU heat pumps visible to `session`, for pairing and repair:
   * addresses → GraphQL token → devices per address. Returns
   * `[{ deviceIdent, model, type, serial }]`, each detail Itho's text or ''.
   * The serial number goes only to the heat pump's settings (lib/core.js
   * deviceInfo): never to a log, the pairing list or the diagnostics.
   */
  async discoverDevices(session) {
    const config = await this.config.ensure();
    const params = { [DISCOVERY.stateParam]: session.state, [DISCOVERY.applicationParam]: config.clientId };
    const headers = { [DISCOVERY.stateHeader]: session.state, [DISCOVERY.applicationHeader]: config.clientId, Accept: 'application/json' };

    const addressBody = await this._portalGet(withQuery(`${config.monPortalBaseUrl}${DISCOVERY.addressPath}`, params), headers, 'addresses');
    const addresses = addressBody && Array.isArray(addressBody.addresses) ? addressBody.addresses : null;
    if (!addresses) throw new IthoError(CODES.BAD_RESPONSE, 'addresses: unexpected answer');
    const addressIds = [...new Set(addresses.map((a) => Number(a && a.id)).filter((id) => Number.isSafeInteger(id)))];
    if (addressIds.length === 0) return [];

    const tokenBody = await this._portalGet(withQuery(config.graphqlAuthenticationUrl, params), headers, 'graphql token');
    const jwtToken = tokenBody && tokenBody.jwt && typeof tokenBody.jwt.jwtToken === 'string' ? tokenBody.jwt.jwtToken : null;
    if (!jwtToken) throw new IthoError(CODES.BAD_RESPONSE, 'graphql token: unexpected answer');

    const found = new Map();
    for (const addressId of addressIds) {
      let res;
      try {
        res = await this.transport({
          method: 'POST',
          url: config.graphqlEndpoint,
          headers: { Authorization: `Bearer ${jwtToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ query: graphqlDevicesQuery(addressId) }),
        });
      } catch (err) {
        throw new IthoError(CODES.NETWORK, `devices: ${err instanceof IthoError ? err.message : 'network error'}`, { transient: true });
      }
      const body = this._portalResult(res, 'devices');
      const results = body && body.data && body.data.allAddress && Array.isArray(body.data.allAddress.results)
        ? body.data.allAddress.results : null;
      if (!results) {
        const n = body && Array.isArray(body.errors) ? body.errors.length : 0;
        throw new IthoError(CODES.BAD_RESPONSE, `devices: unexpected answer${n ? ` (${n} GraphQL errors)` : ''}`);
      }
      for (const address of results) {
        for (const device of (address && Array.isArray(address.devices) ? address.devices : [])) {
          const model = device && device.deviceModel ? device.deviceModel : {};
          const type = model.deviceType && typeof model.deviceType.name === 'string' ? model.deviceType.name : '';
          const ident = device && typeof device.deviceIdent === 'string' ? device.deviceIdent.trim() : '';
          if (type.trim().toUpperCase() !== DISCOVERY.heatPumpType || !DEVICE_ID_RE.test(ident)) continue;
          found.set(ident.toLowerCase(), {
            deviceIdent: ident, model: detail(model.name), type: detail(type), serial: detail(device.serialNumber),
          });
        }
      }
    }
    return [...found.values()];
  }
}

module.exports = { READ_ONLY_PATHS, IthoClient };
