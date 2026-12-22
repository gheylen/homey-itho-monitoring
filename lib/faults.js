'use strict';

const { ERROR_LOG } = require('./contract');
const { problemTag } = require('./problems');
const { CODES, IthoError } = require('./errors');
const { addDays, dayNumber, localDay } = require('./time');

/**
 * Itho's error log lists, per fault, the days it occurred: UTC instants at
 * local midnight ("2026-08-18T22:00:00Z" is 19 August in Brussels), unsorted
 * and sometimes duplicated. Days are therefore keyed by their local date in
 * the Homey's time zone, never by the UTC date.
 */

/** The number before " - " in a description such as "36 - OpenTherm communicatie fout" (lib/contract.js ERROR_LOG). */
function parseFaultCode(description) {
  const m = ERROR_LOG.descriptionPattern.exec(description || '');
  return m ? Number(m[1]) : null;
}

/**
 * Parse an errornotifications answer into faults sorted by key:
 * `[{ key, code, description, days }]`, `days` sorted and de-duplicated.
 */
function parseFaults(json, timeZone) {
  if (!Array.isArray(json)) {
    throw new IthoError(CODES.BAD_RESPONSE, 'errornotifications: not a list', {
      problem: problemTag('faults', 'errornotifications: the answer is not a list'),
    });
  }
  const byKey = new Map();
  for (const entry of json) {
    if (!entry || typeof entry !== 'object') continue;
    const description = typeof entry.description === 'string' ? entry.description.trim() : '';
    const raw = entry.code;
    const explicit = raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null;
    const code = explicit !== null ? explicit : parseFaultCode(description);
    const key = code !== null ? String(code) : description;
    if (!key) continue;
    let fault = byKey.get(key);
    if (!fault) {
      fault = {
        key, code, description: description || `Code ${code}`, days: new Set(),
      };
      byKey.set(key, fault);
    }
    for (const stamp of Array.isArray(entry.timeStamps) ? entry.timeStamps : []) {
      const ms = Date.parse(stamp);
      if (Number.isFinite(ms)) fault.days.add(localDay(ms, timeZone));
    }
  }
  return [...byKey.values()]
    .map((f) => ({ ...f, days: [...f.days].sort() }))
    .filter((f) => f.days.length > 0)
    .sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }));
}

/**
 * An errornotifications answer against lib/contract.js: the problems found
 * (lib/problems.js). An entry without the description's "<code> - " or without
 * its list of days means Itho changed the format: codes, the fault names
 * and the days of a fault are then lost.
 */
function faultLogProblems(json) {
  const entries = Array.isArray(json) ? json.filter((e) => e && typeof e === 'object') : [];
  const problems = [];
  if (entries.some((e) => typeof e.description !== 'string' || (e.description.trim() && parseFaultCode(e.description) === null))) {
    problems.push('errornotifications: a description does not start with "<code> - "');
  }
  if (entries.some((e) => !Array.isArray(e.timeStamps))) problems.push('errornotifications: an entry has no timeStamps list');
  if (entries.some((e) => Array.isArray(e.timeStamps) && e.timeStamps.length > 0 && !e.timeStamps.some((at) => Number.isFinite(Date.parse(at))))) {
    problems.push('errornotifications: a list of timeStamps holds no date');
  }
  return problems;
}

/**
 * Whether the log cannot be read any more: there are entries, and not one looks
 * as Itho's do. One odd entry among good ones is a fault worth telling.
 */
function faultLogUnreadable(json) {
  const entries = Array.isArray(json) ? json.filter((e) => e && typeof e === 'object') : [];
  return entries.length > 0 && entries.every((e) => faultLogProblems([e]).length > 0);
}

/**
 * Whether `days[index]` starts an episode: the same fault was not logged on
 * any of the `quietDays` days before it. With 14 quiet days, a previous log
 * on D-15 leaves D-14..D-1 quiet and D fires; a previous log on D-14 does not.
 */
function isEpisodeStart(days, index, quietDays) {
  if (index === 0) return true;
  return dayNumber(days[index]) - dayNumber(days[index - 1]) > quietDays;
}

/**
 * The seen state after the first successful fetch: the newest day of every
 * fault, so nothing in the existing history ever fires. `floor` bounds what
 * counts as new for a fault that appears later under a code never seen before.
 */
function seedSeen(faults, today) {
  const codes = {};
  for (const f of faults) codes[f.key] = f.days[f.days.length - 1];
  return { floor: addDays(today, -2), codes };
}

/**
 * Events to fire: a (fault, day) pair fires when the day is newer than the
 * newest day already seen for that fault, and it starts an episode (see
 * isEpisodeStart). Returns the events (oldest first) and the new seen state,
 * whose floor follows `today`: a code first seen next year has no old days to tell.
 * The day right after the newest one seen is the same day in another time zone,
 * or the same episode: never news.
 */
function detectNewFaults(faults, seen, quietDays, today = null) {
  const codes = { ...(seen && seen.codes) };
  const floor = seen && seen.floor ? seen.floor : null;
  const nextFloor = today && (!floor || addDays(today, -2) > floor) ? addDays(today, -2) : floor;
  const events = [];
  for (const f of faults) {
    const last = codes[f.key] || floor;
    f.days.forEach((day, index) => {
      if (last && day <= last) return;
      if (codes[f.key] && dayNumber(day) - dayNumber(last) <= 1) return;
      if (isEpisodeStart(f.days, index, quietDays)) {
        events.push({
          key: f.key, code: f.code, description: f.description, date: day,
        });
      }
    });
    const newest = f.days[f.days.length - 1];
    if (!codes[f.key] || newest > codes[f.key]) codes[f.key] = newest;
  }
  events.sort((a, b) => (a.date === b.date ? a.key.localeCompare(b.key, 'en', { numeric: true }) : a.date.localeCompare(b.date)));
  return { events, seen: { floor: nextFloor, codes } };
}

/** The most recently logged fault: `{ description, date }`, or null. */
function latestFault(faults) {
  let best = null;
  for (const f of faults) {
    const day = f.days[f.days.length - 1];
    if (!best || day > best.date) best = { description: f.description, code: f.code, date: day };
  }
  return best;
}

/**
 * Whether the newest fault day is `today` or the day before (local
 * YYYY-MM-DD): drives alarm_generic. Yesterday counts because a fault of
 * today may show up in Itho's log only later.
 */
function hasRecentFault(faults, today) {
  const yesterday = addDays(today, -1);
  return faults.some((f) => f.days.some((day) => day >= yesterday && day <= today));
}

module.exports = {
  faultLogProblems, faultLogUnreadable, parseFaultCode, parseFaults, isEpisodeStart, seedSeen, detectNewFaults, latestFault, hasRecentFault,
};
