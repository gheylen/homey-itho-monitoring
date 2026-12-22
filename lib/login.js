'use strict';

const { URL, URLSearchParams } = require('url');
const { B2C, SSO, fill } = require('./contract');
const { CookieJar } = require('./cookies');
const { CODES, IthoError } = require('./errors');
const { withQuery } = require('./http');
const { NO_PROBLEMS, problemTag } = require('./problems');
const { cleanSession, sessionFromJwt } = require('./session');

/*
 * Log in with e-mail address and password the way the portal does in a browser:
 *
 *   initiate      GET {authEndpoint}/sso/initiate?redirect=<portal>&application_id=<client id>
 *                 → 302 to Azure AD B2C's authorize endpoint
 *   page          GET it → 200 sign-in page; its SETTINGS and SA_FIELDS scripts hold
 *                 csrf, transId, tenant, policy and the form's field ids
 *   selfasserted  POST {b2c}{tenant}/SelfAsserted?tx=..&p=.. with the credentials
 *                 → {"status":"200"}, or {"status":"400","message":..} when refused
 *   confirmed     GET {b2c}{tenant}/api/{api}/confirmed?csrf_token=..&tx=..&p=..
 *                 → an auto-submitting form_post page, or a redirect
 *   sso-return    POST that form to Itho's SSO callback and follow redirects until
 *                 one points at the portal: <portal>?token=<JWT>
 *   token         build the session from the JWT
 *
 * The authorize request asks for response_mode=form_post. Selfasserted and
 * confirmed are sent in the formats the sign-in page's own script builds.
 *
 * The portal URL that carries the token is never requested: the token is read
 * from the redirect and the flow stops there.
 */

const STEPS = Object.freeze({
  INITIATE: 'initiate',
  PAGE: 'page',
  SELFASSERTED: 'selfasserted',
  CONFIRMED: 'confirmed',
  SSO_RETURN: 'sso-return',
  TOKEN: 'token',
});
const MAX_REDIRECTS = 10;
const STEP_TIMEOUT_MS = 20 * 1000;
const SELFASSERTED_TIMEOUT_MS = 30 * 1000;
const MESSAGE_MAX_CHARS = 200;
const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

function header(res, name) {
  const headers = (res && res.headers) || {};
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'an invalid address';
  }
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
};

function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] !== '#') return NAMED_ENTITIES[entity.toLowerCase()] || match;
    const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

/** A server message fit for a log line: no markup, one line, capped. */
function cleanMessage(text) {
  return decodeEntities(String(text).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, MESSAGE_MAX_CHARS);
}

/** The JSON object assigned to `var <name> = {...}` in a page's script, or null. */
function extractJsonVar(html, name) {
  const m = new RegExp(`\\bvar\\s+${name}\\s*=\\s*\\{`).exec(html);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const c = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === '{') {
      depth += 1;
    } else if (c === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** A name from a server page, fit for a log line and a problem record. */
function safeName(value) {
  return String(value).replace(/[^\w.-]/g, '?').slice(0, 60);
}

/**
 * The sign-in form from B2C's page: `{ form }`, or `{ problem }` (with
 * `unsupported` when the form asks for more than e-mail and password).
 * The page's SETTINGS hold csrf, transId, tenant and policy; its SA_FIELDS
 * list the form's fields, read as they are (measured: logonIdentifier, password).
 */
function parseSignInPage(html) {
  const settings = extractJsonVar(html, B2C.settingsVar);
  if (!settings) return { problem: `no ${B2C.settingsVar} script on the page` };
  const hosts = settings.hosts && typeof settings.hosts === 'object' ? settings.hosts : {};
  const form = {
    api: settings.api, csrf: settings.csrf, transId: settings.transId, tenant: hosts.tenant, policy: hosts.policy,
  };
  const missing = Object.keys(form).filter((k) => typeof form[k] !== 'string' || form[k] === '')
    .map((k) => (k === 'tenant' || k === 'policy' ? `hosts.${k}` : k));
  if (missing.length > 0) return { problem: `${B2C.settingsVar} lacks ${missing.join(', ')}` };
  if (!form.tenant.startsWith('/')) return { problem: `${B2C.settingsVar} holds an unexpected tenant path` };

  const saFields = extractJsonVar(html, B2C.fieldsVar);
  const fields = saFields && Array.isArray(saFields.AttributeFields)
    ? saFields.AttributeFields.filter((f) => f && typeof f.ID === 'string' && f.ID)
    : null;
  if (!fields) return { problem: `no ${B2C.fieldsVar}.AttributeFields on the page` };
  const password = fields.find((f) => f.IS_PASSWORD === true);
  const identifier = fields.find((f) => f !== password && B2C.identifierPattern.test(f.ID));
  if (!password || !identifier) {
    const lacking = [identifier ? null : 'an e-mail', password ? null : 'a password'].filter(Boolean).join(' and ');
    return { problem: `the sign-in form has no ${lacking} field (${fields.map((f) => safeName(f.ID)).join(', ') || 'no fields'})` };
  }
  const extra = fields.filter((f) => f !== password && f !== identifier && f.IS_REQ === true).map((f) => safeName(f.ID));
  if (extra.length > 0) {
    return { problem: `the sign-in form asks for more than e-mail and password (${extra.join(', ')})`, unsupported: true };
  }
  return { form: { ...form, identifier: identifier.ID, password: password.ID } };
}

function attribute(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  if (!m) return null;
  return decodeEntities(m[1] !== undefined ? m[1] : m[2]);
}

/** An auto-submitting POST form (B2C's form_post answer): `{ action, fields }` of its hidden inputs, or null. */
function parseFormPost(html) {
  const formTag = /<form\b[^>]*>/i.exec(html);
  if (!formTag) return null;
  const method = (attribute(formTag[0], 'method') || 'get').toLowerCase();
  const action = attribute(formTag[0], 'action');
  if (method !== 'post' || !action) return null;
  const end = html.toLowerCase().indexOf('</form>', formTag.index);
  const inner = html.slice(formTag.index, end < 0 ? html.length : end);
  const fields = {};
  for (const [input] of inner.matchAll(/<input\b[^>]*>/gi)) {
    const name = attribute(input, 'name');
    if ((attribute(input, 'type') || 'text').toLowerCase() === 'hidden' && name) fields[name] = attribute(input, 'value') || '';
  }
  return { action, fields };
}

/** Where a password or an authorization code may be posted: Itho's B2C tenant or Itho's own domain, over https. */
function trustedPostTarget(url) {
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  return u.protocol === 'https:' && (host === B2C.tenantHost || host === B2C.ithoDomain || host.endsWith(`.${B2C.ithoDomain}`));
}

const TRUSTED_HOSTS = `${B2C.tenantHost} or a ${B2C.ithoDomain} host`;

function encodeForm(fields) {
  return Object.entries(fields).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

/** One login attempt: its own cookie jar, redirect count and error wording. */
class LoginAttempt {
  constructor({ transport, config, now }) {
    this.transport = transport;
    this.portal = new URL(config.portalUrl);
    this.sso = new URL(config.authEndpoint).origin;
    this.jar = new CookieJar({ now });
    this.redirects = 0;
    this.credentialsSent = false;
  }

  /**
   * An unexpected answer. While the password is out and not yet accepted it
   * is fatal, as repeating it could lock the account; otherwise it is
   * retried later, unless `fatal` says it needs the user. It means Itho
   * changed its login (a problem `<step>: <detail>`), unless `problem` is
   * false (an answer about this account) or names the change itself.
   */
  fail(step, detail, {
    status, fatal = this.credentialsSent, code = CODES.LOGIN_UNSUPPORTED, problem = `${step}: ${detail}`,
  } = {}) {
    return new IthoError(fatal ? code : CODES.LOGIN_FAILED, `login ${step}: ${detail}`, {
      status, transient: !fatal, step, ...(problem ? { problem: problemTag('login', problem) } : {}),
    });
  }

  resolve(step, location, base) {
    try {
      return new URL(location, base).toString();
    } catch {
      throw this.fail(step, 'an invalid redirect address');
    }
  }

  async send(step, {
    method = 'GET', url, headers = {}, body, timeoutMs = STEP_TIMEOUT_MS,
  }) {
    if (!/^https:\/\//i.test(url)) throw this.fail(step, `refusing a non-https address on ${hostOf(url)}`);
    const cookie = this.jar.header(url);
    let res;
    try {
      res = await this.transport({
        method, url, headers: cookie ? { ...headers, Cookie: cookie } : headers, body, timeoutMs,
      });
    } catch (err) {
      // transport messages name host and path only, never the query
      const reason = err instanceof IthoError ? err.message : 'network error';
      throw new IthoError(CODES.LOGIN_FAILED, `login ${step}: ${reason}`, { transient: true, step });
    }
    this.jar.store(url, header(res, 'set-cookie'));
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      throw new IthoError(CODES.LOGIN_FAILED, `login ${step}: HTTP ${res.status}`, { status: res.status, transient: true, step });
    }
    return res;
  }

  /** Itho's SSO as config.php names it, and where a password may go. */
  trustedHop(url) {
    return trustedPostTarget(url) || new URL(url).origin === this.sso;
  }

  isPortal(url) {
    return new URL(url).origin === this.portal.origin;
  }

  tokenAt(step, url) {
    const u = new URL(url);
    const token = u.searchParams.get(SSO.tokenParam) || new URLSearchParams(u.hash.replace(/^#/, '')).get(SSO.tokenParam);
    if (token) return token;
    const error = SSO.errorParams.map((name) => u.searchParams.get(name)).find(Boolean);
    throw this.fail(step, `back at the portal without a token${error ? ` (${cleanMessage(error)})` : ''}`, {
      problem: `${step}: back at the portal without a token`,
    });
  }

  /** Follow redirects. Stops before any request to the portal and returns the token of that redirect. */
  async follow(step, res, url) {
    let current = res;
    let currentUrl = url;
    while (current.status >= 300 && current.status < 400) {
      const location = header(current, 'location');
      if (!location) throw this.fail(step, `HTTP ${current.status} without a location`, { status: current.status });
      const next = this.resolve(step, location, currentUrl);
      if (this.isPortal(next)) return { token: this.tokenAt(step, next) };
      // once logged in, an address may carry the authorization code
      if (step !== STEPS.PAGE && !this.trustedHop(next)) throw this.fail(step, `refusing a redirect to ${hostOf(next)}`);
      this.redirects += 1;
      if (this.redirects > MAX_REDIRECTS) throw this.fail(step, `more than ${MAX_REDIRECTS} redirects`);
      current = await this.send(step, { url: next, headers: { Accept: HTML_ACCEPT } });
      currentUrl = next;
    }
    return { res: current, url: currentUrl };
  }
}

/** passwordLogin's steps; returns the session. */
async function loginSteps({
  transport, config, email, password, log = () => {}, now = Date.now,
}) {
  const a = new LoginAttempt({ transport, config, now });
  const say = (line) => log(`Login ${line}`);

  const initiateUrl = withQuery(`${config.authEndpoint}${SSO.initiatePath}`, {
    [SSO.initiateParams.redirect]: config.portalUrl, [SSO.initiateParams.applicationId]: config.clientId,
  });
  const first = await a.send(STEPS.INITIATE, { url: initiateUrl, headers: { Accept: HTML_ACCEPT } });
  if (first.status < 300 || first.status >= 400) {
    throw a.fail(STEPS.INITIATE, `HTTP ${first.status}, expected a redirect to the sign-in page`, { status: first.status });
  }
  const signIn = header(first, 'location');
  say(`initiate: HTTP ${first.status} to ${hostOf(signIn ? a.resolve(STEPS.INITIATE, signIn, initiateUrl) : '')}`);

  let hop = await a.follow(STEPS.PAGE, first, initiateUrl);
  if (!hop.token) {
    const pageUrl = hop.url;
    if (hop.res.status !== 200) throw a.fail(STEPS.PAGE, `HTTP ${hop.res.status}`, { status: hop.res.status });
    const parsed = parseSignInPage(hop.res.body || '');
    if (!parsed.form) throw a.fail(STEPS.PAGE, parsed.problem, { fatal: parsed.unsupported === true });
    const { form } = parsed;
    const { origin } = new URL(pageUrl);
    say(`page: HTTP 200 from ${hostOf(pageUrl)}, ${safeName(form.api)} (${safeName(form.policy)}), fields ${safeName(form.identifier)} and ${safeName(form.password)}`
      + `${form.api === B2C.expectedApi ? '' : `; lib/contract.js expects api ${B2C.expectedApi}`}`);

    // As the page's script does: tx and csrf go into the URLs as they are.
    const P = B2C.params;
    const selfAsserted = `${origin}${form.tenant}${B2C.selfAssertedPath}?${P.tx}=${form.transId}&${P.policy}=${form.policy}`;
    if (!trustedPostTarget(selfAsserted)) {
      say(`${STEPS.SELFASSERTED}: refusing to send the password to ${hostOf(selfAsserted)}: not ${TRUSTED_HOSTS}`);
      throw a.fail(STEPS.SELFASSERTED, `refusing to send the password to ${hostOf(selfAsserted)}`, { fatal: true });
    }
    a.credentialsSent = true;
    const answer = await a.send(STEPS.SELFASSERTED, {
      method: 'POST',
      url: selfAsserted,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json, text/javascript, */*; q=0.01',
        [B2C.csrfHeader]: form.csrf,
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
        Referer: pageUrl,
      },
      body: `${B2C.requestType}&${form.identifier}=${encodeURIComponent(email)}&${form.password}=${encodeURIComponent(password)}`,
      timeoutMs: SELFASSERTED_TIMEOUT_MS,
    });
    if (answer.status !== 200) throw a.fail(STEPS.SELFASSERTED, `HTTP ${answer.status}`, { status: answer.status });
    let result = null;
    try {
      result = JSON.parse(answer.body);
    } catch {
      result = null;
    }
    if (!result || typeof result !== 'object' || result.status === undefined) {
      throw a.fail(STEPS.SELFASSERTED, 'HTTP 200 without B2C\'s status answer', { status: 200 });
    }
    if (String(result.status) !== B2C.acceptedStatus) {
      const message = cleanMessage(result.message || '');
      const code = B2C.lockedPattern.test(message) ? CODES.ACCOUNT_LOCKED : CODES.BAD_CREDENTIALS;
      throw new IthoError(code, `login ${STEPS.SELFASSERTED}: refused (status ${result.status})${message ? `: ${message}` : ''}`, {
        step: STEPS.SELFASSERTED, detail: message || undefined,
      });
    }
    say(`${STEPS.SELFASSERTED}: credentials accepted`);
    // Accepted: repeating the password can no longer lock the account, so a later surprise is retried.
    a.credentialsSent = false;

    const confirmedUrl = `${origin}${form.tenant}${fill(B2C.confirmedPath, { api: form.api })}`
      + `?${P.csrf}=${form.csrf}&${P.tx}=${form.transId}&${P.policy}=${form.policy}`;
    const confirmed = await a.send(STEPS.CONFIRMED, { url: confirmedUrl, headers: { Accept: HTML_ACCEPT, Referer: pageUrl } });
    if (confirmed.status >= 300 && confirmed.status < 400) {
      say(`${STEPS.CONFIRMED}: HTTP ${confirmed.status} redirect`);
      hop = await a.follow(STEPS.SSO_RETURN, confirmed, confirmedUrl);
    } else if (confirmed.status === 200) {
      const post = parseFormPost(confirmed.body || '');
      if (!post) {
        const next = extractJsonVar(confirmed.body || '', B2C.settingsVar);
        const api = next && typeof next.api === 'string' ? safeName(next.api) : null;
        if (api && B2C.twoStepPattern.test(api)) {
          throw a.fail(STEPS.CONFIRMED, `the login asks for two-step verification (${api})`, {
            status: 200, code: CODES.LOGIN_TWO_STEP, fatal: true, problem: false,
          });
        }
        // a page that asks for a further step (new terms, a password change) needs the user, as two-step does
        if (api) throw a.fail(STEPS.CONFIRMED, `the login asks for a further step (${api})`, { status: 200, fatal: true });
        throw a.fail(STEPS.CONFIRMED, 'HTTP 200 with neither a form nor a redirect', { status: 200 });
      }
      const E = B2C.formPostError;
      if (post.fields[E.error]) {
        // B2C refused this account at this step (access_denied and the like): not a change at Itho, and it needs the user
        throw a.fail(STEPS.CONFIRMED, `B2C answered with an error: ${cleanMessage(post.fields[E.description] || post.fields[E.error])}`, {
          fatal: true, problem: false,
        });
      }
      const action = a.resolve(STEPS.CONFIRMED, post.action, confirmedUrl);
      if (a.isPortal(action)) throw a.fail(STEPS.CONFIRMED, 'the form posts to the portal itself');
      if (!trustedPostTarget(action)) {
        say(`${STEPS.CONFIRMED}: refusing to post the authorization code to ${hostOf(action)}: not ${TRUSTED_HOSTS}`);
        throw a.fail(STEPS.CONFIRMED, `refusing to post the authorization code to ${hostOf(action)}`, { fatal: true });
      }
      say(`${STEPS.CONFIRMED}: HTTP 200, form_post to ${hostOf(action)}`);
      const back = await a.send(STEPS.SSO_RETURN, {
        method: 'POST',
        url: action,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded', Accept: HTML_ACCEPT, Origin: origin, Referer: `${origin}/`,
        },
        body: encodeForm(post.fields),
      });
      hop = await a.follow(STEPS.SSO_RETURN, back, action);
    } else {
      throw a.fail(STEPS.CONFIRMED, `HTTP ${confirmed.status}`, { status: confirmed.status });
    }
    if (!hop.token) {
      throw a.fail(STEPS.SSO_RETURN, `HTTP ${hop.res.status} on ${hostOf(hop.url)} without a redirect to the portal`, { status: hop.res.status });
    }
  }
  say(`${STEPS.SSO_RETURN}: redirect to ${a.portal.host} with a token after ${a.redirects} redirect(s); the portal itself is not requested`);

  // No signature check: the token comes straight from Itho's SSO over TLS and the key would come from
  // the same server, so a check adds no trust, while a key rotation would lock the app out.
  let session;
  try {
    session = sessionFromJwt(hop.token);
  } catch {
    throw a.fail(STEPS.TOKEN, 'the token could not be read', { fatal: true });
  }
  const expires = Number.isFinite(session.expiresAt) ? new Date(session.expiresAt).toISOString() : 'unknown';
  say(`${STEPS.TOKEN}: session expires ${expires}${session.refreshToken ? '' : '; no refresh token'}`);
  return cleanSession({ ...session, appId: session.appId || config.clientId });
}

/**
 * Log in and return `{ session }`. Errors are IthoErrors with a
 * `step` and a secret-free message naming the step, the HTTP status and, for
 * a refusal, B2C's own message:
 * - BAD_CREDENTIALS: B2C refused the e-mail address or password (fatal);
 * - ACCOUNT_LOCKED: B2C refused because the account is locked (fatal);
 * - LOGIN_TWO_STEP: B2C asks for two-step verification (fatal);
 * - LOGIN_UNSUPPORTED: any other answer the app cannot handle while the
 *   password is out and not yet accepted, a further step B2C asks for, an
 *   error B2C answers for this account, or a host the app will not post to (fatal);
 * - LOGIN_FAILED: network errors, 5xx, 429 and other surprises before the
 *   password is sent or after B2C accepted it (transient).
 * A surprise that means Itho changed its login is also a problem in
 * `problems` (area login); a login that works ends the login problems, except
 * those in `keep` (lib/auth.js: a refusal lasts until Itho accepts a request).
 */
async function passwordLogin({ problems = NO_PROBLEMS, keep = [], ...o }) {
  try {
    const session = await loginSteps(o);
    problems.observe('app', 'login', keep);
    return { session };
  } catch (err) {
    if (err && err.problem) problems.seen('app', err.problem.area, err.problem.what);
    throw err;
  }
}

module.exports = {
  extractJsonVar, passwordLogin, parseSignInPage, parseFormPost,
};
