'use strict';

const { COUNTER_CAPABILITIES } = require('./capabilities');
const { efficiency, groundHeatReturned } = require('./efficiency');
const { aggregateEnergy, kwhToday } = require('./energy');
const { historyStats, normalizeHistory } = require('./history');
const { isNum } = require('./num');
const { addDays } = require('./time');

/**
 * Payloads for the dashboard widgets, built from a device snapshot (see
 * WpuController#snapshot). They read only what the app already holds: no
 * widget request ever reaches Itho.
 */

const WIDGETS = Object.freeze(['status', 'energy', 'hotwater']);

function num(v) {
  return isNum(v) ? v : null;
}

function counters(snap) {
  return COUNTER_CAPABILITIES.map((c) => num(snap.values[c]));
}

function base(snap) {
  return {
    name: snap.name || null,
    available: snap.available !== false,
    loginExpired: Boolean(snap.loginExpired),
    dataAt: num(snap.dataAt),
  };
}

/** The tank's hot-water colour (widgets/status: --itho-hot-water) and what it is mixed with, per theme. */
const HOT_WATER_RGB = Object.freeze([0xC2, 0x25, 0x5C]);
const TANK_BASE = Object.freeze({ light: [0xFF, 0xFF, 0xFF], dark: [0x1C, 0x1C, 0x1E] });
const TANK_TEXT = Object.freeze({ light: '#000000', dark: '#FFFFFF' });

const hex = (rgb) => `#${rgb.map((c) => c.toString(16).padStart(2, '0')).join('')}`.toUpperCase();

/** How strongly a tank half is coloured: 15 °C pale, 60 °C full (0.12 to 0.85); unknown 0.08. */
function heat(temperature) {
  if (typeof temperature !== 'number') return 0.08;
  return Math.max(0.12, Math.min(0.85, ((temperature - 15) / 45) * 0.85));
}

/**
 * A tank half's colours per theme, `{ light, dark }` of `{ fill, text }`: an
 * opaque fill, black text on the light theme and white on the dark one. The
 * fill stops at 85 % colour, so the text keeps at least 4.5:1 (WCAG 2 formula,
 * test/widgets.test.js).
 */
function tankShade(temperature) {
  const k = heat(temperature);
  return Object.fromEntries(Object.entries(TANK_BASE).map(([theme, baseRgb]) => {
    const fill = baseRgb.map((c, i) => Math.round(c + (HOT_WATER_RGB[i] - c) * k));
    return [theme, { fill: hex(fill), text: TANK_TEXT[theme] }];
  }));
}

function statusPayload(snap) {
  const v = snap.values;
  const tankTop = num(v['measure_temperature.tank_top']);
  const tankBottom = num(v['measure_temperature.tank_bottom']);
  return {
    ...base(snap),
    mode: typeof v.itho_mode === 'string' ? v.itho_mode : null,
    compressor: typeof v.itho_compressor === 'boolean' ? v.itho_compressor : null,
    tankTop,
    tankBottom,
    tankTopShade: tankShade(tankTop),
    tankBottomShade: tankShade(tankBottom),
    room: num(v['measure_temperature.room']),
    setpoint: num(v.itho_setpoint),
    outdoor: num(v['measure_temperature.outdoor']),
  };
}

function hotWaterPayload(snap, nowMs) {
  const v = snap.values;
  const today = kwhToday(snap.kwhBaseline, counters(snap), nowMs, snap.timeZone);
  return {
    ...base(snap),
    mode: typeof v.itho_mode === 'string' ? v.itho_mode : null,
    tankTop: num(v['measure_temperature.tank_top']),
    tankBottom: num(v['measure_temperature.tank_bottom']),
    threshold: num(snap.settings && snap.settings.hw_low_threshold),
    litres: num(v.itho_hot_water_litres),
    kwhToday: today ? { value: today.values[1], since: today.since, fromMidnight: today.fromMidnight } : null,
    run: snap.hwRun && typeof snap.hwRun === 'object' ? {
      running: Boolean(snap.hwRun.running),
      startedAt: num(snap.hwRun.startedAt),
      endedAt: num(snap.hwRun.endedAt),
    } : null,
  };
}

/** The day before a period's first bucket: its counters at the end of that day are the period's start. */
function periodBase(period, firstKey) {
  if (!firstKey) return null;
  if (period === 'month') return addDays(firstKey, -1);
  if (period === 'year') return addDays(`${firstKey}-01`, -1);
  return addDays(`${firstKey}-01-01`, -1);
}

/**
 * Energy per mode for a period, with the period's efficiency estimate (null
 * under 30 days or with missing data, lib/efficiency.js) and the heat passive
 * cooling put into the ground (null unless it rose), both from stored days.
 */
function energyPayload(snap, period, nowMs) {
  const values = counters(snap);
  const live = values.some((x) => x !== null) ? { atMs: num(snap.dataAt) || nowMs, values } : null;
  const { days } = normalizeHistory(snap.kwhHistory);
  const energy = aggregateEnergy({
    days, live, period, nowMs,
  });
  const from = periodBase(energy.period, energy.buckets.length > 0 ? energy.buckets[0].key : null);
  const scop = from ? efficiency(days, from, energy.today) : null;
  return {
    ...base(snap),
    ...energy,
    efficiency: scop ? { value: scop.value, days: scop.days } : null,
    groundHeatReturnedKwh: from ? groundHeatReturned(days, from, energy.today) : null,
    history: historyStats(snap.kwhHistory),
  };
}

function widgetPayload(widget, snap, { period, nowMs = Date.now() } = {}) {
  if (widget === 'status') return statusPayload(snap);
  if (widget === 'hotwater') return hotWaterPayload(snap, nowMs);
  if (widget === 'energy') return energyPayload(snap, period, nowMs);
  throw new Error('unknown widget');
}

module.exports = {
  WIDGETS, widgetPayload,
};
