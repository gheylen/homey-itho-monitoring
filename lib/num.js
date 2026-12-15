'use strict';

/** Number helpers shared by lib/: a usable number is a finite one. */

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function round(v, decimals = 2) {
  const f = 10 ** decimals;
  return Math.round(v * f) / f;
}

module.exports = { isNum, round };
