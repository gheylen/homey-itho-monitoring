'use strict';

const { formatTime } = require('./time');

/**
 * The app settings page (settings/index.html) is a read-only status page:
 * the login, Itho data problems (lib/problems.js), each heat pump's data
 * and history, and the last events. It
 * reads one object from the app's Web API (api.js); nothing secret is in
 * it, and the e-mail address is masked. The diagnostics text is the same
 * content as plain text, for a bug report.
 */

/** "resident.person@mailbox.test" → "r***@m***.test". */
function maskEmail(email) {
  const text = String(email || '');
  const at = text.lastIndexOf('@');
  if (at <= 0) return '***';
  const domain = text.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return `${text[0]}***@${domain.slice(0, 1)}***${dot > 0 ? domain.slice(dot) : ''}`;
}

/** Fields of a heat pump meant for a bug report: in the diagnostics text, not on the page. */
const DIAGNOSTICS_ONLY = Object.freeze(['counterSource', 'valueTimes']);

/**
 * Itho's timestamps of the values, newest first, grouped per minute: the
 * biggest group by its count, the others by metric name (an old value
 * stands out).
 */
function valueTimesText(groups) {
  if (!groups || groups.length === 0) return null;
  const biggest = Math.max(...groups.map((g) => g.names.length));
  const named = groups.findIndex((g) => g.names.length === biggest);
  return groups.map((g, i) => `${g.at} for ${i === named && biggest > 1 ? `${biggest} values` : g.names.join(', ')}`).join('; ');
}

function minutesSince(ms, nowMs) {
  return Number.isFinite(ms) ? Math.max(0, Math.round((nowMs - ms) / 60000)) : null;
}

/** The report as plain English text; heat pumps by number, not by their names. */
function diagnosticsText(r) {
  const or = (v, fallback) => (v === null || v === undefined ? fallback : v);
  const lines = [
    `Itho Daalderop WPU ${or(r.version, '?')}, status at ${or(r.generatedAt, '?')} (${r.timeZone})`,
    `Account: ${or(r.account, 'none')}`,
    `Login: ${r.login}; session expires ${or(r.expiresAt, 'unknown')}; next renewal ${or(r.nextRenewalAt, 'none planned')}`
      + `${r.nextLoginAt ? `; next login not before ${r.nextLoginAt}` : ''}`,
    r.problems.length === 0 ? 'Itho data: no problem noticed' : `Itho data problems (${r.problems.length}):`,
    ...r.problems.map((p) => `  ${p.area}: ${p.what}; since ${p.since}`),
  ];
  r.heatPumps.forEach((h, i) => {
    lines.push(`Heat pump ${i + 1}: ${h.available ? 'available' : 'unavailable'}; `
      + `data ${h.dataAgeMinutes === null ? 'none yet' : `${h.dataAgeMinutes} min old`}; `
      + `history ${h.historyDays} day(s), backfill ${h.backfillDone ? 'done' : 'running'}; `
      + `${or(h.counterSource, 'counter source not known yet')}; `
      + `efficiency (12 months) ${or(h.scop, 'not known yet')}`);
    const times = valueTimesText(h.valueTimes);
    if (times) lines.push(`  Itho timestamps: ${times}`);
  });
  lines.push(`Events (newest first, ${r.events.length}):`);
  for (const e of r.events) lines.push(`${e.at}  ${e.text}`);
  return `${lines.join('\n')}\n`;
}

/**
 * @param {object} o
 * @param {object} o.app AppCore#status()
 * @param {object[]} o.heatPumps `{ name, available, ...WpuController#status() }`
 * @param {(text: string) => string} o.redact applied to the diagnostics text
 */
function statusReport({
  app, heatPumps, nowMs, timeZone, language, version, redact = (text) => text,
}) {
  const time = (ms) => formatTime(ms, timeZone, language);
  const timeGroups = (times) => {
    const groups = new Map();
    const entries = Object.entries(times || {}).sort(([, a], [, b]) => b - a);
    for (const [name, ms] of entries) {
      const at = time(ms);
      if (!groups.has(at)) groups.set(at, []);
      groups.get(at).push(name);
    }
    return [...groups].map(([at, names]) => ({ at, names }));
  };
  const pumps = heatPumps.map((h) => ({
    name: h.name,
    available: h.available !== false,
    dataAt: time(h.dataAt),
    dataAgeMinutes: minutesSince(h.dataAt, nowMs),
    historyDays: h.historyDays,
    backfillDone: h.backfillDone,
    counterSource: h.counterSource,
    valueTimes: timeGroups(h.valueTimes),
    scop: typeof h.scop === 'number' ? h.scop : null,
  }));
  const report = {
    version,
    generatedAt: time(nowMs),
    timeZone,
    account: app.account,
    login: app.login,
    expiresAt: time(app.expiresAt),
    nextRenewalAt: time(app.nextRenewalAt),
    nextLoginAt: time(app.nextLoginAt),
    // without the scope: a heat pump's id stays out of the page
    problems: (app.problems || []).map((p) => ({
      area: p.area, what: p.what, text: p.text || p.what, since: time(p.since),
    })),
    heatPumps: pumps.map((p) => Object.fromEntries(Object.entries(p).filter(([key]) => !DIAGNOSTICS_ONLY.includes(key)))),
    events: app.events.map((e) => ({ at: time(e.at), text: e.text })),
  };
  report.text = redact(diagnosticsText({ ...report, heatPumps: pumps }));
  return report;
}

module.exports = { maskEmail, statusReport };
