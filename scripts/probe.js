'use strict';

/*
 * npm run probe -- <snapshot directory>
 *
 * Reads Itho's portal once, read-only, on a PC (never on the Homey), to see
 * what Itho changed: it logs in with the app's own lib/, reads config.php,
 * the account's heat pumps, latestmetrics, one day's report and the error
 * log, writes an anonymised snapshot to the directory and prints a diff
 * against lib/contract.js and test/fixtures. See docs/when-itho-changes.md.
 *
 * The e-mail address and password are asked on the terminal without echo
 * and only kept in memory. Every request goes through guardTransport, which
 * refuses anything outside the read-only list.
 */

const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { IthoClient } = require('../lib/client');
const { ConfigManager } = require('../lib/config');
const {
  API, B2C, CONFIG, DISCOVERY, REPORT, SSO,
} = require('../lib/contract');
const { faultLogProblems } = require('../lib/faults');
const { reportProblems } = require('../lib/history');
const { httpsTransport } = require('../lib/http');
const { extractJsonVar, parseSignInPage, passwordLogin } = require('../lib/login');
const { parseLatestMetrics, readMetrics } = require('../lib/metrics');
const { decodeReport } = require('../lib/report');
const { DAY_MS } = require('../lib/time');

const FIXTURES = path.join(__dirname, '..', 'test', 'fixtures');
const PLACEHOLDER_EMAIL = 'resident.person@mailbox.test';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EMAIL_RE = /[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+\.[a-z]{2,}/gi;
const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
/** Keys whose values are personal: removed whatever they hold. */
const PERSONAL_KEYS = /^(e-?mail|mailaddress|username|(first|last|full)_?name|street|city|zip|postal_?code|house_?number|address(_?line)?\d*|phone|serial_?number)$/i;
/** Keys whose values are secret: config.php's api_key, client_id and public_key, any token. */
const SECRET_KEYS = /key|secret|token|password|client_?id|jwt/i;

/** A regular expression for a contract path template: `{name}` matches one path segment; `tail` matches the end of a path only. */
function templateRe(template, { tail = false } = {}) {
  const escaped = template.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{\w+\\?\}/g, '[^/?&]+');
  return new RegExp(`${tail ? '' : '^'}${escaped}$`);
}

function isGraphqlQuery(body) {
  try {
    const { query } = JSON.parse(body);
    return typeof query === 'string' && query.trim().startsWith('{') && !/\bmutation\b/i.test(query);
  } catch {
    return false;
  }
}

/** The monitoring API's read-only paths with their methods (lib/client.js READ_ONLY_PATHS builds the same). */
const API_READS = Object.freeze([
  ['POST', templateRe(API.paths.latestMetrics)],
  ['GET', templateRe(API.paths.errorNotifications.split('?')[0])],
  ['GET', templateRe(API.paths.report.split('?')[0])],
]);

/** Why a request is not on the read-only list, or null when it is. `config` is null until config.php was read. */
function refusal({ method = 'GET', url, body }, config) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'an invalid address';
  }
  const m = String(method).toUpperCase();
  if (u.protocol !== 'https:') return 'not https';
  if (m === 'GET' && url === CONFIG.url) return null;
  if (!config) return 'only config.php before the configuration is known';
  const host = u.hostname.toLowerCase();
  const at = `${u.origin}${u.pathname}`;
  const b2c = host === B2C.tenantHost;
  const itho = host === B2C.ithoDomain || host.endsWith(`.${B2C.ithoDomain}`);
  const sso = u.origin === new URL(config.authEndpoint).origin;
  const reads = [
    // the login, as lib/login.js does it
    m === 'GET' && at === `${config.authEndpoint}${SSO.initiatePath}`,
    m === 'GET' && b2c && u.pathname.endsWith(B2C.authorizePath),
    m === 'POST' && b2c && u.pathname.endsWith(B2C.selfAssertedPath),
    m === 'GET' && b2c && templateRe(B2C.confirmedPath, { tail: true }).test(u.pathname),
    (m === 'POST' || m === 'GET') && itho && u.pathname === SSO.callbackPath,
    m === 'GET' && sso && u.pathname === SSO.returnPath,
    // the heat pumps on the account, as pairing does it
    m === 'GET' && at === `${config.monPortalBaseUrl}${DISCOVERY.addressPath}`,
    m === 'GET' && url.startsWith(config.graphqlAuthenticationUrl),
    m === 'POST' && url === config.graphqlEndpoint && isGraphqlQuery(body),
  ];
  if (reads.some(Boolean)) return null;
  const prefix = `${config.monitoringBaseUrl}${API.prefix}`;
  if (url.startsWith(prefix)) {
    const rest = url.slice(prefix.length).split('?')[0];
    if (API_READS.some(([allowed, re]) => allowed === m && re.test(rest))) return null;
  }
  return 'not on the read-only list';
}

/**
 * A transport that refuses every request outside the read-only list before
 * it goes out; `onExchange(req, res)` sees each allowed request's answer.
 */
function guardTransport(transport, { getConfig, onExchange = () => {} }) {
  return async (req) => {
    const why = refusal(req, getConfig());
    if (why) {
      let where = 'an invalid address';
      try {
        const u = new URL(req.url);
        where = `${u.host}${u.pathname}`;
      } catch {
        // keep the generic wording
      }
      throw new Error(`probe: refused ${String(req.method || 'GET').toUpperCase()} ${where}: ${why}`);
    }
    const res = await transport(req);
    onExchange(req, res);
    return res;
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** What the sign-in page shows of B2C's contract: names only, never the csrf or transaction values. */
function signInMarkers(html) {
  const settings = extractJsonVar(html, B2C.settingsVar);
  const saFields = extractJsonVar(html, B2C.fieldsVar);
  const hosts = settings && settings.hosts && typeof settings.hosts === 'object' ? settings.hosts : {};
  return {
    settingsKeys: settings ? Object.keys(settings).sort() : null,
    api: settings ? settings.api || null : null,
    tenant: hosts.tenant || null,
    policy: hosts.policy || null,
    fields: saFields && Array.isArray(saFields.AttributeFields)
      ? saFields.AttributeFields.map((f) => ({ ID: f && f.ID, IS_PASSWORD: f && f.IS_PASSWORD, IS_REQ: f && f.IS_REQ }))
      : null,
    problem: parseSignInPage(html).problem || null,
  };
}

/**
 * Read Itho once through the guard: `{ snapshot parts, secrets }`. A step
 * that fails is noted and the probe goes on where it can.
 */
async function runProbe({
  transport, email, password, now = Date.now,
}) {
  let config = null;
  let configBody = null;
  let signInPage = null;
  const trace = [];
  const guarded = guardTransport(transport, {
    getConfig: () => config,
    onExchange: (req, res) => {
      const u = new URL(req.url);
      trace.push({ method: String(req.method || 'GET').toUpperCase(), at: `${u.host}${u.pathname}`, status: res.status });
      if (req.url === CONFIG.url && res.status === 200) configBody = res.body;
      if (u.pathname.endsWith(B2C.authorizePath) && res.status === 200) signInPage = res.body;
    },
  });
  const notes = [];
  const problems = {
    seen: (scope, area, what) => notes.push(`${area}: ${what.text || what}`),
    observe: (scope, area, whats) => whats.forEach((what) => notes.push(`${area}: ${what.text || what}`)),
    over: () => {},
  };
  const steps = {};
  const step = async (name, fn) => {
    try {
      const value = await fn();
      steps[name] = 'ok';
      return value;
    } catch (err) {
      steps[name] = `failed: ${err.message}`;
      return null;
    }
  };
  const store = new Map();
  const out = {
    probe: {
      at: new Date(now()).toISOString(), steps, notes, trace,
    },
  };
  const secrets = [email, password];
  const finish = () => ({
    parts: {
      ...out,
      config: configBody ? safeJson(configBody) : null,
      signIn: signInPage ? signInMarkers(signInPage) : null,
    },
    secrets,
  });

  const configs = new ConfigManager({ transport: guarded, store: { get: (k) => store.get(k), set: (k, v) => store.set(k, v) }, problems });
  config = await step('config', () => configs.refresh({ force: true }));
  if (!config) return finish();
  secrets.push(config.apiKey, Buffer.from(config.apiKey, 'base64').toString('utf8'), config.clientId);

  const login = await step('login', () => passwordLogin({
    transport: guarded, config, email, password, now, problems,
  }));
  if (!login) return finish();
  const { session } = login;
  secrets.push(session.state, session.refreshToken);

  const client = new IthoClient({
    transport: guarded,
    config: { ensure: async () => config, refresh: async () => config, ageMs: () => 0 },
    sessions: {
      ensureFresh: async () => session, afterRefusal: async () => session, refusedAfterLogin() {}, accepted() {},
    },
    now,
    problems,
  });
  const devices = await step('heat pumps', () => client.discoverDevices(session));
  if (!devices || devices.length === 0) return finish();
  secrets.push(...devices.map((d) => d.deviceIdent));
  const id = devices[0].deviceIdent;

  out.latestmetrics = await step('latestmetrics', () => client.latestMetrics([id]));
  const yesterday = Math.floor(now() / DAY_MS) * DAY_MS - DAY_MS;
  out.reports = {};
  for (const logTypeId of REPORT.logTypeIds) {
    out.reports[logTypeId] = await step(`report logTypeId=${logTypeId}`, () => client.report(id, { start: yesterday, takeMinutes: 1440, logTypeId }));
  }
  out.errornotifications = await step('errornotifications', () => client.errorNotifications(id));
  return finish();
}

/**
 * The snapshot without anything personal: device ids become placeholders,
 * e-mail addresses the placeholder address, tokens and keys `[redacted]`,
 * personal fields `[removed]`. Throws when a secret survives anyway.
 */
function anonymise(parts, secrets) {
  const known = secrets.filter((s) => typeof s === 'string' && s.length >= 6);
  const ids = new Map();
  const placeholder = (uuid) => {
    const key = uuid.toLowerCase();
    if (!ids.has(key)) ids.set(key, `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, '0')}`);
    return ids.get(key);
  };
  const text = (value) => {
    let out = value.replace(UUID_RE, placeholder);
    for (const secret of known) out = out.split(secret).join('[redacted]');
    return out.replace(JWT_RE, '[jwt]').replace(EMAIL_RE, PLACEHOLDER_EMAIL);
  };
  const walk = (value, key = '') => {
    if (typeof value === 'string') {
      if (PERSONAL_KEYS.test(key)) return '[removed]';
      if (SECRET_KEYS.test(key)) return '[redacted]';
      if (key === 'id' && /^\d+_\d+$/.test(value)) return value.replace(/^\d+_/, '0_');
      return text(value);
    }
    if (typeof value === 'number' && (key === 'deviceId' || PERSONAL_KEYS.test(key) || SECRET_KEYS.test(key))) return 0;
    if (Array.isArray(value)) return value.map((v) => walk(v, key));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [text(k), walk(v, k)]));
    return value;
  };
  const snapshot = walk(parts);
  const json = JSON.stringify(snapshot);
  const lower = json.toLowerCase();
  const left = known.filter((s) => lower.includes(s.toLowerCase()));
  const emails = (json.match(EMAIL_RE) || []).filter((e) => e !== PLACEHOLDER_EMAIL);
  if (left.length > 0 || emails.length > 0 || JWT_RE.test(json)) {
    throw new Error('probe: the snapshot still holds a secret or a personal value; nothing was written');
  }
  return snapshot;
}

function fixtureJson(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
}

/**
 * What the snapshot shows against lib/contract.js and test/fixtures, one
 * line each: `-` missing, `+` new, `~` changed.
 */
function compareSnapshot(snapshot) {
  const lines = [];
  const { probe } = snapshot;
  for (const [name, result] of Object.entries(probe.steps)) if (result !== 'ok') lines.push(`~ ${name}: ${result}`);
  for (const note of probe.notes) lines.push(`~ ${note}`);
  for (const t of probe.trace) if (t.status >= 400) lines.push(`~ ${t.method} ${t.at}: HTTP ${t.status}`);

  if (snapshot.config) {
    for (const [field, { path: keyPath, url }] of Object.entries(CONFIG.fields)) {
      const value = keyPath.reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), snapshot.config);
      if (value === undefined || value === null || value === '') lines.push(`- config.php: ${keyPath.join('.')} (${field}) is missing`);
      else if (url && !/^https:\/\//i.test(String(value))) lines.push(`~ config.php: ${keyPath.join('.')} is not an https address`);
    }
  }
  if (snapshot.signIn) {
    if (snapshot.signIn.problem) lines.push(`~ sign-in page: ${snapshot.signIn.problem}`);
    if (snapshot.signIn.api && snapshot.signIn.api !== B2C.expectedApi) lines.push(`~ sign-in page: api ${snapshot.signIn.api}, lib/contract.js expects ${B2C.expectedApi}`);
  }

  if (snapshot.latestmetrics) {
    const entryId = Object.keys((snapshot.latestmetrics || {}).results || {})[0];
    try {
      const metrics = parseLatestMetrics(snapshot.latestmetrics, entryId);
      const { missing, invalid } = readMetrics(metrics);
      for (const name of missing) lines.push(`- metric ${name} (lib/contract.js) is missing`);
      for (const name of invalid) lines.push(`~ metric ${name} = ${metrics.get(name).value}, not what lib/contract.js expects`);
      const saved = parseLatestMetrics(fixtureJson('latestmetrics.json'), Object.keys(fixtureJson('latestmetrics.json').results)[0]);
      for (const name of metrics.keys()) if (!saved.has(name)) lines.push(`+ metric ${name} (not in test/fixtures/latestmetrics.json)`);
      for (const name of saved.keys()) if (!metrics.has(name)) lines.push(`- metric ${name} (in test/fixtures/latestmetrics.json)`);
    } catch (err) {
      lines.push(`~ latestmetrics: ${err.message}`);
    }
  }

  const savedCategories = new Set(decodeReport(fixtureJson('report-day.json')).map((s) => s.category));
  for (const [logTypeId, answer] of Object.entries(snapshot.reports || {})) {
    if (!answer) continue;
    try {
      const decoded = decodeReport(answer);
      for (const problem of reportProblems(decoded).problems) lines.push(`~ report logTypeId=${logTypeId}: ${problem.text}`);
      const categories = new Set(decoded.map((s) => s.category));
      for (const c of categories) if (!savedCategories.has(c)) lines.push(`+ report logTypeId=${logTypeId}: category ${c} (not in test/fixtures/report-day.json)`);
      for (const c of savedCategories) if (!categories.has(c)) lines.push(`- report logTypeId=${logTypeId}: category ${c} (in test/fixtures/report-day.json)`);
    } catch (err) {
      lines.push(`~ report logTypeId=${logTypeId}: ${err.message}`);
    }
  }

  if (snapshot.errornotifications) {
    for (const problem of faultLogProblems(snapshot.errornotifications)) lines.push(`~ ${problem}`);
    const keys = (list) => new Set((Array.isArray(list) ? list : []).flatMap((e) => (e && typeof e === 'object' ? Object.keys(e) : [])));
    const now = keys(snapshot.errornotifications);
    const saved = keys(fixtureJson('errornotifications.json'));
    for (const k of now) if (!saved.has(k)) lines.push(`+ errornotifications field ${k} (not in test/fixtures/errornotifications.json)`);
    if (now.size > 0) for (const k of saved) if (!now.has(k)) lines.push(`- errornotifications field ${k} (in test/fixtures/errornotifications.json)`);
  }
  return lines;
}

/** Ask on the terminal without echo; resolves with what was typed. */
function askHidden(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    if (!input.isTTY || typeof input.setRawMode !== 'function') {
      reject(new Error('probe: run it in a terminal, so the e-mail address and password are asked without echo'));
      return;
    }
    output.write(question);
    let value = '';
    const listener = { onData: null };
    const done = (err) => {
      input.removeListener('data', listener.onData);
      input.setRawMode(false);
      input.pause();
      output.write('\n');
      if (err) reject(err);
      else resolve(value);
    };
    listener.onData = (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          done();
          return;
        }
        if (ch === '\u0003') {
          done(new Error('probe: cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('data', listener.onData);
    input.resume();
  });
}

/** Write the snapshot files and the diff; returns the diff lines. */
function writeSnapshot(dir, snapshot) {
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    'probe.json': snapshot.probe,
    'config.json': snapshot.config,
    'sign-in.json': snapshot.signIn,
    'latestmetrics.json': snapshot.latestmetrics,
    'errornotifications.json': snapshot.errornotifications,
    ...Object.fromEntries(Object.entries(snapshot.reports || {}).map(([logTypeId, answer]) => [`report-day-logtype-${logTypeId}.json`, answer])),
  };
  for (const [name, value] of Object.entries(files)) {
    if (value !== null && value !== undefined) fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
  }
  const lines = compareSnapshot(snapshot);
  fs.writeFileSync(path.join(dir, 'diff.txt'), `${lines.join('\n')}\n`);
  return lines;
}

async function main(argv = process.argv.slice(2), io = { input: process.stdin, output: process.stdout }) {
  const dir = argv[0];
  if (!dir) {
    io.output.write('Usage: npm run probe -- <snapshot directory>\n');
    return 2;
  }
  io.output.write('Reads Itho\'s portal once, read-only. Nothing you type is stored.\n');
  const email = (await askHidden('Itho e-mail address (not shown): ', io)).trim();
  const password = await askHidden('Itho password (not shown): ', io);
  const { parts, secrets } = await runProbe({
    transport: httpsTransport({ userAgent: 'homey-itho-monitoring-probe' }),
    email,
    password,
  });
  const snapshot = anonymise(parts, secrets);
  const lines = writeSnapshot(dir, snapshot);
  io.output.write(`Snapshot written to ${dir}\n`);
  io.output.write(lines.length > 0 ? `${lines.join('\n')}\n` : 'No differences against lib/contract.js and test/fixtures.\n');
  return 0;
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  }, (err) => {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  anonymise, askHidden, compareSnapshot, guardTransport, main, refusal, runProbe, writeSnapshot,
};
