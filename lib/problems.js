'use strict';

/**
 * Itho data problems: Itho serves something this app does not expect
 * (lib/contract.js), such as a metric that stopped arriving or a changed
 * login page. Kept in memory for the status page; each problem is logged
 * once when it appears and once when it is over, and `onLasting` runs once
 * when it has lasted an hour (the app trigger "Itho data problem").
 *
 * A problem is `{ scope, area, what, key, args, since }`: scope is a heat
 * pump's id or 'app', area one of login, config, live, history, faults.
 * `what` names it in English (logs, diagnostics) without a device id, URL
 * query or server text; `key` and `args` show it in the user's language
 * (locales `problems.<key>`), for the Flow token and the status page. A
 * problem with a known meaning is made by problem(key, args); any other
 * text is an unexpected answer, shown with the English text as detail.
 */

const en = require('../locales/en.json');

const LASTING_MS = 60 * 60 * 1000;
const WHAT_MAX_CHARS = 200;

const NO_PROBLEMS = Object.freeze({ seen() {}, observe() {}, over() {} });

/** The English text of each problem with a known meaning; locales `problems.<key>` holds it per language. */
const TEXTS = {
  no_new_values: () => 'no new values from Itho for over an hour',
  faults_unchecked: () => 'the fault log was not checked for 6 hours',
  history_stall: () => 'no kWh history step succeeded for 24 hours',
  login_refused: () => 'Itho refuses the session from a fresh login',
  metric_missing: ({ name }) => `metric ${name} is missing`,
  metric_unusable: ({ name }) => `metric ${name} has an unusable value`,
  not_found: ({ path }) => `HTTP 404 on ${path}`,
  category_missing: ({ id, name }) => `report category ${id} (${name}) is missing`,
  category_unit: ({
    id, name, unit, expected,
  }) => `report category ${id} (${name}) has unit ${unit}, expected ${expected}`,
};

/** A problem with a known meaning (TEXTS): its English text and what shows it in the user's language. */
function problem(key, args = {}) {
  return { key, args, text: TEXTS[key](args).slice(0, WHAT_MAX_CHARS) };
}

/** `what` as a problem: a plain text is an unexpected answer, with the text as its detail. */
function asProblem(what) {
  if (what && typeof what === 'object') return what;
  const text = String(what).slice(0, WHAT_MAX_CHARS);
  return { key: 'unexpected', args: { detail: text }, text };
}

/** The English template under `key` in locales/en.json: the default translation. */
function english(key) {
  return key.split('.').reduce((node, part) => (node && typeof node === 'object' ? node[part] : undefined), en) || key;
}

/** A locale template with its `{name}` placeholders filled in, as the settings page does. */
function fill(template, args = {}) {
  return String(template).replace(/\{(\w+)\}/g, (m, name) => (name in args ? String(args[name]) : m));
}

/** An IthoError tag: this failure is a problem in `area` (recorded by whoever catches it). */
function problemTag(area, what) {
  return { area, what: asProblem(what) };
}

class Problems {
  /** `t(key)` gives a locale template in the user's language (Homey's `__`); English by default. */
  constructor({
    now = Date.now, log = () => {}, onLasting = () => {}, t = english,
  } = {}) {
    this.now = now;
    this.log = log;
    this.onLasting = onLasting;
    this.t = t;
    this._all = new Map();
  }

  /** `scope` sees `what` (a text, or a problem()) in `area`; `since`, when known, is when it began. */
  seen(scope, area, what, since = this.now()) {
    const p = asProblem(what);
    const key = `${scope}\n${area}\n${p.text}`;
    if (!this._all.has(key)) {
      this._all.set(key, {
        scope, area, what: p.text, key: p.key, args: p.args, since, fired: false,
      });
      this.log(`Itho data problem (${area}): ${p.text}`);
    }
    this.check();
  }

  /** The check of `area` in `scope` found exactly these problems: the scope's others in that area are over. */
  observe(scope, area, whats = []) {
    const now = whats.map(asProblem);
    const texts = now.map((p) => p.text);
    for (const [key, p] of this._all) {
      if (p.scope !== scope || p.area !== area || texts.includes(p.what)) continue;
      this._all.delete(key);
      this.log(`Itho data problem over (${area}): ${p.what}`);
    }
    for (const what of now) this.seen(scope, area, what);
  }

  /** One problem of `scope` in `area` is over; the area's others stay. */
  over(scope, area, what) {
    const key = `${scope}\n${area}\n${asProblem(what).text}`;
    const p = this._all.get(key);
    if (!p) return;
    this._all.delete(key);
    this.log(`Itho data problem over (${area}): ${p.what}`);
  }

  /** Forget a scope (a heat pump that was removed). */
  forget(scope) {
    for (const [key, p] of this._all) if (p.scope === scope) this._all.delete(key);
  }

  /** Run `onLasting` once for each problem that has lasted an hour. */
  check() {
    for (const p of this._all.values()) {
      if (p.fired || this.now() - p.since < LASTING_MS) continue;
      p.fired = true;
      try {
        this.onLasting(`${fill(this.t(`settings.areas.${p.area}`))}: ${this.describe(p)}`, p.scope);
      } catch (err) {
        this.log(`Data problem callback failed: ${err.message}`);
      }
    }
  }

  /** A problem in the user's language. */
  describe(p) {
    return fill(this.t(`problems.${p.key}`), p.args);
  }

  /** The current problems, oldest first; `text` is `what` in the user's language. */
  list() {
    return [...this._all.values()].sort((a, b) => a.since - b.since).map((p) => ({
      scope: p.scope, area: p.area, what: p.what, text: this.describe(p), since: p.since,
    }));
  }
}

module.exports = {
  LASTING_MS, NO_PROBLEMS, Problems, problem, problemTag,
};
