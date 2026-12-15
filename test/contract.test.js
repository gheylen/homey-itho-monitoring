'use strict';

/*
 * Every Itho name lives in lib/contract.js, so a change at Itho is a one-file
 * fix (docs/when-itho-changes.md). This test fails when a metric name, a
 * report category id, or an Itho host or path appears in the code of another
 * lib/ file. Comments may name them.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const contract = require('../lib/contract');

const LIB = path.join(__dirname, '..', 'lib');
const ITHO_HOST = /climateforlife|b2clogin|bettywebblocks|azurewebsites|config\.php/i;

function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object' && !(value instanceof RegExp)) Object.values(value).forEach((v) => strings(v, out));
  return out;
}

const { METRICS, REPORT } = contract;
const METRIC_NAMES = [METRICS.values, METRICS.flags].flatMap((list) => Object.values(list).map((m) => m.name));
const CATEGORY_IDS = REPORT.categories.map((c) => String(c.id));
/** Paths up to their first placeholder: '/sso/initiate', 'v2/devices/' (of 'v2/devices/{deviceId}/report/'). */
const PATHS = [...new Set(strings(contract).filter((s) => /^(\/|v2\/)/.test(s)).map((s) => s.split('{')[0]))];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const RULES = [
  ...[...METRIC_NAMES, ...CATEGORY_IDS].map((name) => [name, new RegExp(`(?<![\\w.])${escape(name)}(?!\\w)`)]),
  ...PATHS.map((p) => [p, new RegExp(escape(p))]),
  ['an Itho host', ITHO_HOST],
];

/** A source without its comments: block comments, and line comments that start a line or follow a space. */
function code(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
}

test('lib/contract.js holds the Itho names this test looks for', () => {
  assert.ok(METRIC_NAMES.length > 20, `${METRIC_NAMES.length} metric names`);
  assert.deepEqual(CATEGORY_IDS, ['124', '125', '126', '123', '439', '440']);
  for (const p of ['/sso/initiate', '/sso/session/validate', 'v2/realtimemetrics/latestmetrics']) assert.ok(PATHS.includes(p), p);
  const caught = (src) => RULES.filter(([, re]) => re.test(src)).map(([name]) => name);
  assert.deepEqual(caught("m.get('P_Sens'); x.category === 439; get(base + '/sso/initiate')"), ['P_Sens', '439', '/sso/initiate']);
  assert.deepEqual(caught('METRICS.values.pressure.name; 4390; P_SensX'), []);
  assert.equal(code("const a = 'P_Sens'; // 'OT_Room'\n/* 'T_Outdoor' */ const u = 'https://x';"), "const a = 'P_Sens'; \n const u = 'https://x';");
});

test('no Itho metric name, report category, host or path is in the code of lib/ outside lib/contract.js', () => {
  const files = fs.readdirSync(LIB).filter((f) => f.endsWith('.js') && f !== 'contract.js');
  assert.ok(files.length > 25, `${files.length} files`);
  const found = [];
  for (const file of files) {
    const src = code(fs.readFileSync(path.join(LIB, file), 'utf8'));
    for (const [name, re] of RULES) if (re.test(src)) found.push(`${file}: ${name}`);
  }
  assert.deepEqual(found, []);
});
