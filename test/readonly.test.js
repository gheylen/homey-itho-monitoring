'use strict';

/*
 * The app is read-only. Itho's portal also has endpoints that change device
 * settings or start a live stream; none of them may appear anywhere in the
 * app's source, so no request path can ever be built for them.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['.git', 'node_modules', '.homeybuild', 'test']);
const TEXT = /\.(js|json|html|md|txt)$/i;
// Built from parts so this test file does not contain the strings it hunts for.
const FORBIDDEN = [
  ['device', 'write-setting'],
  ['realtimemetrics', 'negotiate'],
  ['start', 'monitordevices'],
  ['stop', 'monitordevices'],
].map(([a, b]) => (a === 'device' || a === 'realtimemetrics' ? `${a}/${b}` : `${a}${b}`));
const FORBIDDEN_WORDS = ['negotiate', 'write-setting', 'monitordevices'].map((w) => w.toLowerCase());

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (TEXT.test(entry.name)) out.push(full);
  }
  return out;
}

test('no forbidden endpoint appears in the source', () => {
  const files = walk(ROOT);
  assert.ok(files.some((f) => f.endsWith(path.join('lib', 'client.js'))), 'lib/client.js scanned');
  assert.ok(files.length > 15, `scanned ${files.length} files`);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8').toLowerCase();
    for (const needle of [...FORBIDDEN, ...FORBIDDEN_WORDS]) {
      assert.ok(!text.includes(needle.toLowerCase()), `${path.relative(ROOT, file)} contains ${needle}`);
    }
  }
});

test('requests only go out through the allowlist in lib/client.js, built from lib/contract.js', () => {
  // No other module holds a monitoring API path.
  for (const file of walk(ROOT).filter((f) => f.endsWith('.js'))) {
    if (file.endsWith(path.join('lib', 'contract.js'))) continue;
    const text = fs.readFileSync(file, 'utf8');
    // a string literal holding an API path; comments may name one
    assert.ok(!/[`'"][^`'"\n]*(?:api\/v2\/|v2\/devices|realtimemetrics)/.test(text), `${path.relative(ROOT, file)} builds an API path`);
  }
});
