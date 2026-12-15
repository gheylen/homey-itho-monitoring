'use strict';

const { addDays, localDay, localHour } = require('./time');

/**
 * Whether `hour` (0-23) lies in [start, end). A window with end < start runs
 * past midnight; start === end is an empty window (alert off).
 */
function inWindow(hour, start, end) {
  const s = Math.trunc(start);
  const e = Math.trunc(end);
  if (s === e) return false;
  if (s < e) return hour >= s && hour < e;
  return hour >= s || hour < e;
}

/**
 * The local day a window belongs to: the day it started. For a window past
 * midnight, the hours after midnight count for the previous day, so the
 * alert still fires at most once per window.
 */
function windowDay(nowMs, timeZone, start, end) {
  const day = localDay(nowMs, timeZone);
  const hour = localHour(nowMs, timeZone);
  return Math.trunc(start) > Math.trunc(end) && hour < Math.trunc(end) ? addDays(day, -1) : day;
}

/**
 * Decide whether `hot_water_low` fires now. It fires at most once per local
 * day, only inside [windowStart, windowEnd) in the Homey's time zone, and
 * only while the tank top is below the threshold.
 */
function checkHotWaterLow({
  nowMs, timeZone, tankTop, threshold, windowStart, windowEnd, lastFiredDay,
}) {
  if (typeof tankTop !== 'number' || !Number.isFinite(tankTop)) return { fire: false };
  if (!inWindow(localHour(nowMs, timeZone), windowStart, windowEnd)) return { fire: false };
  const day = windowDay(nowMs, timeZone, windowStart, windowEnd);
  if (lastFiredDay === day) return { fire: false, day };
  if (!(tankTop < threshold)) return { fire: false, day };
  return { fire: true, day };
}

/** Run listener of the `tank_top_below` trigger: the value crossed from at-or-above to below. */
function crossedBelow(previous, current, threshold) {
  return typeof previous === 'number' && typeof current === 'number'
    && previous >= threshold && current < threshold;
}

/**
 * Track hot-water runs from the mode: `{ running, startedAt, endedAt, lastSeenAt }`.
 * `atMs` is when Itho sampled the mode (its metric timestamp).
 */
function trackHotWaterRun(state, { mode, atMs }) {
  const s = {
    running: false, startedAt: null, endedAt: null, lastSeenAt: null, ...(state || {}),
  };
  if (mode === 'hot_water') {
    if (!s.running) {
      s.running = true;
      s.startedAt = atMs;
    }
    s.lastSeenAt = atMs;
  } else if (mode && s.running) {
    s.running = false;
    s.endedAt = atMs;
  }
  return s;
}

module.exports = {
  inWindow, windowDay, checkHotWaterLow, crossedBelow, trackHotWaterRun,
};
