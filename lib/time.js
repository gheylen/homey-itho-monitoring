'use strict';

/**
 * Time zone helpers. Apps SDK v3 runs every app in UTC, so local dates and
 * hours are always computed for an explicit IANA zone (the Homey's own, from
 * `homey.clock.getTimezone()`).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const formatters = new Map();

function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || timeZone === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

function safeTimeZone(timeZone) {
  return isValidTimeZone(timeZone) ? timeZone : 'UTC';
}

function formatter(timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    // hourCycle h23: `hour12: false` can render midnight as "24".
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock parts of instant `ms` in `timeZone`. */
function zonedParts(ms, timeZone) {
  const out = {};
  for (const part of formatter(safeTimeZone(timeZone)).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
  }
  if (out.hour === 24) out.hour = 0;
  return {
    year: out.year, month: out.month, day: out.day, hour: out.hour, minute: out.minute, second: out.second,
  };
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/** Local calendar date of instant `ms` as 'YYYY-MM-DD'. */
function localDay(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

function localHour(ms, timeZone) {
  return zonedParts(ms, timeZone).hour;
}

/** Whole-day ordinal of a 'YYYY-MM-DD' date; differences are calendar days, DST-free. */
function dayNumber(day) {
  const [y, m, d] = day.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}

function addDays(day, n) {
  const ms = (dayNumber(day) + n) * DAY_MS;
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

/** Offset of `timeZone` from UTC at instant `ms`, in ms (positive east of UTC). */
function tzOffsetMs(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The instant at which the wall clock in `timeZone` shows the given parts. */
function zonedTimeToUtc({
  year, month, day, hour = 0, minute = 0, second = 0, ms = 0,
}, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const first = guess - tzOffsetMs(guess, timeZone);
  return guess - tzOffsetMs(first, timeZone);
}

/** Locales for dates shown to the user, by Homey language; any other language gets the English one. */
const DATE_LOCALES = Object.freeze({
  en: 'en-GB', nl: 'nl', de: 'de', fr: 'fr', es: 'es',
});

function dateLocale(language) {
  return Object.hasOwn(DATE_LOCALES, language) ? DATE_LOCALES[language] : DATE_LOCALES.en;
}

/** A local day (YYYY-MM-DD) as "19 Aug 2026" (en) or "19 aug 2026" (nl); the day string itself when Intl cannot. */
function formatDay(day, language) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof day === 'string' ? day : '');
  if (!m) return String(day);
  try {
    // The day is a calendar date already: format it in UTC, so no zone can move it.
    return new Intl.DateTimeFormat(dateLocale(language), {
      day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
    }).format(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  } catch {
    return day;
  }
}

/** An instant as date and time in the Homey's zone, e.g. "14 Dec 2026, 15:04"; null for no instant. */
function formatTime(ms, timeZone, language) {
  if (!Number.isFinite(ms)) return null;
  try {
    return new Intl.DateTimeFormat(dateLocale(language), {
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: safeTimeZone(timeZone),
    }).format(ms);
  } catch {
    return new Date(ms).toISOString();
  }
}

module.exports = {
  DAY_MS,
  formatDay,
  formatTime,
  localDay,
  localHour,
  dayNumber,
  addDays,
  zonedTimeToUtc,
};
