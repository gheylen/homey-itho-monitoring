'use strict';

const { CONFIG, pick } = require('./contract');
const { CODES, IthoError } = require('./errors');
const { NO_PROBLEMS, problem, problemTag } = require('./problems');

/**
 * Itho's portal publishes its runtime configuration at CONFIG.url (JSON
 * served as text/html). It holds the API base URLs and the portal's client
 * id, api key and public key, so nothing of the kind is hardcoded in this app.
 */
const CONFIG_URL = CONFIG.url;
/** The file's name, for log lines and problem records. */
const CONFIG_NAME = CONFIG_URL.slice(CONFIG_URL.lastIndexOf('/') + 1);
const CONFIG_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function httpsUrl(value) {
  return typeof value === 'string' && /^https:\/\/[^\s/]+/i.test(value.trim()) ? value.trim() : null;
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function withSlash(url) {
  return url.endsWith('/') ? url : `${url}/`;
}

function withoutSlash(url) {
  return url.replace(/\/+$/, '');
}

function configError(message, what) {
  return new IthoError(CODES.CONFIG, message, { problem: problemTag('config', what) });
}

/** Parse and check config.php against the contract. Errors never quote the body; they name the missing keys. */
function parseConfig(body) {
  let raw;
  try {
    raw = JSON.parse(body);
  } catch {
    throw configError('The portal configuration is not valid JSON', `${CONFIG_NAME} is not JSON`);
  }
  if (!raw || typeof raw !== 'object') throw configError('The portal configuration is empty', `${CONFIG_NAME} is empty`);
  const f = {};
  const missing = [];
  for (const [field, { path, url }] of Object.entries(CONFIG.fields)) {
    f[field] = (url ? httpsUrl : text)(pick(raw, path));
    if (!f[field]) missing.push(path.join('.'));
  }
  if (missing.length > 0) {
    throw configError(`The portal configuration lacks: ${missing.join(', ')}`, `${CONFIG_NAME} lacks ${missing.join(', ')}`);
  }
  return {
    monitoringBaseUrl: withSlash(f.monitoringBaseUrl),
    monPortalBaseUrl: withSlash(f.monPortalBaseUrl),
    authEndpoint: withoutSlash(f.authEndpoint),
    graphqlAuthenticationUrl: f.graphqlAuthenticationUrl,
    graphqlEndpoint: f.graphqlEndpoint,
    clientId: f.clientId,
    apiKey: f.apiKey,
    portalUrl: withSlash(httpsUrl(pick(raw, CONFIG.portalUrl.path)) || CONFIG.portalFallbackUrl),
  };
}

/**
 * Keeps the last good configuration in a key/value store (the app settings)
 * so a failed fetch, or a key rotation noticed late, does not stop the app.
 */
class ConfigManager {
  constructor({
    transport, store, log = () => {}, now = Date.now, maxAgeMs = CONFIG_MAX_AGE_MS, problems = NO_PROBLEMS,
  }) {
    this.transport = transport;
    this.problems = problems;
    this.store = store;
    this.log = log;
    this.now = now;
    this.maxAgeMs = maxAgeMs;
    this._inflight = null;
  }

  /** The stored copy (lib/store.js discards one stored in another shape, so it is fetched again). */
  get current() {
    const cfg = this.store.get('config');
    return cfg && typeof cfg === 'object' ? cfg : null;
  }

  get fetchedAt() {
    return Number(this.store.get('configFetchedAt')) || 0;
  }

  ageMs() {
    return this.now() - this.fetchedAt;
  }

  /** The stored configuration, fetched first when there is none. */
  async ensure() {
    return this.current || this.refresh({ force: true });
  }

  /** Fetch config.php unless the stored copy is fresh; falls back to the stored copy on failure. */
  refresh({ force = false } = {}) {
    if (!force && this.current && this.ageMs() < this.maxAgeMs) return Promise.resolve(this.current);
    if (!this._inflight) {
      this._inflight = this._fetch().finally(() => {
        this._inflight = null;
      });
    }
    return this._inflight;
  }

  async _fetch() {
    try {
      const res = await this.transport({ method: 'GET', url: CONFIG_URL });
      if (res.status !== 200) {
        throw new IthoError(CODES.CONFIG, `configuration fetch: HTTP ${res.status}`, {
          status: res.status, ...(res.status === 404 ? { problem: problemTag('config', problem('not_found', { path: CONFIG_NAME })) } : {}),
        });
      }
      const cfg = parseConfig(res.body);
      this.problems.observe('app', 'config', []);
      const previous = this.current;
      this.store.set('config', cfg);
      this.store.set('configFetchedAt', this.now());
      if (previous && previous.apiKey !== cfg.apiKey) this.log('Portal configuration refreshed: the api key changed');
      else this.log('Portal configuration refreshed');
      return cfg;
    } catch (err) {
      if (err && err.problem) this.problems.seen('app', err.problem.area, err.problem.what);
      const reason = err instanceof IthoError ? err.message : 'network error';
      if (this.current) {
        this.log(`Portal configuration refresh failed (${reason}); keeping the last good copy`);
        return this.current;
      }
      throw new IthoError(CODES.CONFIG, `Portal configuration unavailable (${reason})`, { transient: true });
    }
  }
}

module.exports = {
  CONFIG_URL, CONFIG_MAX_AGE_MS, parseConfig, ConfigManager,
};
