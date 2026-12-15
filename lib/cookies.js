'use strict';

const { URL } = require('url');

/*
 * A cookie jar for one login attempt: the subset of RFC 6265 the login needs.
 * Set-Cookie with Domain, Path, Max-Age, Expires and Secure is stored, and
 * sent back only to matching hosts and paths. The login crosses three hosts
 * (Itho's SSO, Azure AD B2C, the SSO callback); each must get only its own
 * cookies. Cookie values are never logged.
 */

function domainMatch(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function defaultPath(pathname) {
  if (!pathname || !pathname.startsWith('/')) return '/';
  const i = pathname.lastIndexOf('/');
  return i <= 0 ? '/' : pathname.slice(0, i);
}

function pathMatch(requestPath, cookiePath) {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

function parseSetCookie(line, now) {
  const [pair, ...attributes] = String(line).split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const cookie = {
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    domain: null,
    path: null,
    secure: false,
    expires: null,
  };
  let maxAge = null;
  for (const attribute of attributes) {
    const i = attribute.indexOf('=');
    const key = (i < 0 ? attribute : attribute.slice(0, i)).trim().toLowerCase();
    const value = i < 0 ? '' : attribute.slice(i + 1).trim();
    if (key === 'domain' && value) cookie.domain = value.replace(/^\./, '').toLowerCase();
    else if (key === 'path' && value.startsWith('/')) cookie.path = value;
    else if (key === 'secure') cookie.secure = true;
    else if (key === 'max-age' && /^-?\d+$/.test(value)) maxAge = Number(value);
    else if (key === 'expires') {
      const t = Date.parse(value);
      if (Number.isFinite(t)) cookie.expires = t;
    }
  }
  if (maxAge !== null) cookie.expires = now + maxAge * 1000;
  return cookie;
}

class CookieJar {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this._cookies = [];
  }

  /** Store the Set-Cookie header(s) of a response to `url`. */
  store(url, setCookie) {
    if (setCookie === undefined || setCookie === null) return;
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    for (const line of [].concat(setCookie)) {
      const c = parseSetCookie(line, this.now());
      // a host may only set cookies for itself or a parent domain of itself
      if (!c || (c.domain && !domainMatch(host, c.domain))) continue;
      const cookie = {
        ...c,
        hostOnly: !c.domain,
        domain: c.domain || host,
        path: c.path || defaultPath(u.pathname),
      };
      this._cookies = this._cookies.filter((o) => !(o.name === cookie.name && o.domain === cookie.domain && o.path === cookie.path));
      if (cookie.expires === null || cookie.expires > this.now()) this._cookies.push(cookie);
    }
  }

  /** The Cookie header for a request to `url`, or undefined when no cookie matches. */
  header(url) {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const now = this.now();
    const matching = this._cookies
      .filter((c) => (c.expires === null || c.expires > now)
        && (c.hostOnly ? host === c.domain : domainMatch(host, c.domain))
        && pathMatch(u.pathname || '/', c.path)
        && (!c.secure || u.protocol === 'https:'))
      .sort((a, b) => b.path.length - a.path.length);
    return matching.length > 0 ? matching.map((c) => `${c.name}=${c.value}`).join('; ') : undefined;
  }
}

module.exports = { CookieJar };
