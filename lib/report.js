'use strict';

const { REPORT } = require('./contract');
const { problemTag } = require('./problems');
const { CODES, IthoError } = require('./errors');

/**
 * Decoder for the history endpoint (the report path in lib/contract.js),
 * used for the daily kWh history behind the energy widget (lib/history.js).
 *
 * Each series has a category, a unit id, data (base64 little-endian float32
 * values) and timestamps (base64 little-endian uint32 unix seconds); the
 * field names are in lib/contract.js REPORT.fields.
 */

function decodeFloat32LE(b64) {
  const buf = Buffer.from(b64 || '', 'base64');
  const out = [];
  for (let i = 0; i + 4 <= buf.length; i += 4) out.push(buf.readFloatLE(i));
  return out;
}

function decodeUint32LE(b64) {
  const buf = Buffer.from(b64 || '', 'base64');
  const out = [];
  for (let i = 0; i + 4 <= buf.length; i += 4) out.push(buf.readUInt32LE(i));
  return out;
}

/**
 * `[{ category, unit, points: [{ t (ms), v }] }]`; with `categories`, only
 * those series are decoded (an answer holds about 60).
 */
function decodeReport(json, { categories = null } = {}) {
  if (!Array.isArray(json)) {
    throw new IthoError(CODES.BAD_RESPONSE, 'report: not a list', { problem: problemTag('history', 'report: the answer is not a list') });
  }
  const F = REPORT.fields;
  return json
    .filter((s) => s && typeof s === 'object' && Number.isInteger(s[F.category]))
    .filter((s) => !categories || categories.includes(s[F.category]))
    .map((s) => {
      const values = decodeFloat32LE(s[F.data]);
      const stamps = decodeUint32LE(s[F.timeStamps]);
      const n = Math.min(values.length, stamps.length);
      const points = [];
      for (let i = 0; i < n; i++) points.push({ t: stamps[i] * 1000, v: values[i] });
      return { category: s[F.category], unit: s[F.unit], points };
    });
}

module.exports = { decodeReport };
