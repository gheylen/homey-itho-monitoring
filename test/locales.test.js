'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CODES } = require('../lib/errors');
const { PERIODS } = require('../lib/energy');
const { formatTime } = require('../lib/time');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const en = JSON.parse(read('locales/en.json'));
const nl = JSON.parse(read('locales/nl.json'));

function flatten(obj, prefix = '') {
  return Object.entries(obj).flatMap(([k, v]) => (v && typeof v === 'object' ? flatten(v, `${prefix}${k}.`) : [[`${prefix}${k}`, v]]));
}
function files(dir, pattern) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && pattern.test(e.name))
    .map((e) => path.relative(ROOT, path.join(e.parentPath || e.path, e.name)));
}

const enKeys = new Map(flatten(en));
const nlKeys = new Map(flatten(nl));
const code = ['app.js', ...files('lib', /\.js$/), ...files('drivers', /\.(js|html)$/), ...files('settings', /\.html$/)].map(read).join('\n');
const widgetHtml = files('widgets', /\.html$/).map(read).join('\n');
const modes = JSON.parse(read('.homeycompose/capabilities/itho_mode.json')).values.map((v) => v.id);

test('en and nl have the same keys, all non-empty, with the same placeholders', () => {
  assert.deepEqual([...nlKeys.keys()].sort(), [...enKeys.keys()].sort());
  for (const [key, value] of enKeys) {
    assert.ok(typeof value === 'string' && value.trim(), `en ${key}`);
    assert.ok(typeof nlKeys.get(key) === 'string' && nlKeys.get(key).trim(), `nl ${key}`);
    const holders = (s) => (s.match(/\{\w+\}/g) || []).sort();
    assert.deepEqual(holders(nlKeys.get(key)), holders(value), `placeholders in ${key}`);
  }
});

test('every key the code asks for exists', () => {
  const namespaces = Object.keys(en).join('|');
  const literal = new RegExp(`'((?:${namespaces})\\.[a-z0-9_]+(?:\\.[a-z0-9_]+)*)'`, 'g');
  for (const [, key] of code.matchAll(literal)) assert.ok(enKeys.has(key), key);
  for (const [, args] of widgetHtml.matchAll(/\bt\(([^()]*)\)/g)) {
    for (const [, key] of args.matchAll(/'([a-z_]+)'/g)) {
      if (!key.endsWith('_')) assert.ok(enKeys.has(`widgets.${key}`), `widgets.${key}`);
    }
  }
  for (const c of [...Object.values(CODES), 'unknown']) assert.ok(enKeys.has(`errors.${c}`), `errors.${c}`);
  for (const m of modes) assert.ok(enKeys.has(`mode.${m}`), `mode.${m}`);
  for (const p of PERIODS) assert.ok(enKeys.has(`widgets.period_${p}`), `widgets.period_${p}`);
});

test('no unused keys', () => {
  const all = `${code}\n${widgetHtml}`;
  for (const key of enKeys.keys()) {
    const [ns, ...rest] = key.split('.');
    const last = rest[rest.length - 1];
    const parent = key.slice(0, key.length - last.length);
    let used;
    if (ns === 'errors') used = Object.values(CODES).includes(last) || last === 'unknown' || all.includes(`'${key}'`);
    else if (ns === 'mode') used = modes.includes(last);
    else if (ns === 'widgets') used = all.includes(`'${last}'`) || PERIODS.some((p) => last === `period_${p}`);
    else if (ns === 'energy') used = widgetHtml.includes(`'${last}'`);
    else if (ns === 'problems') used = code.includes(`'${last}'`); // problem('<key>'); lib/problems.js
    else used = all.includes(`'${key}'`) || (all.includes(`'${parent}'`) && all.includes(`'${last}'`));
    assert.ok(used, `unused locale key ${key}`);
  }
});

test('every manifest string has en and nl', () => {
  const manifests = [
    ...files('.homeycompose', /\.json$/),
    ...files('drivers', /\.compose\.json$/),
    ...files('widgets', /\.compose\.json$/),
    '.homeychangelog.json',
  ];
  const check = (node, where) => {
    if (Array.isArray(node)) node.forEach((n, i) => check(n, `${where}[${i}]`));
    else if (node && typeof node === 'object') {
      if (typeof node.en === 'string') assert.ok(typeof node.nl === 'string' && node.nl.trim(), `${where} lacks nl`);
      for (const [k, v] of Object.entries(node)) check(v, `${where}.${k}`);
    }
  };
  for (const file of manifests) check(JSON.parse(read(file)), file);
});

test('user-facing text says heat pump, not device; the login errors read apart', () => {
  const texts = { en: [], nl: [] };
  const collect = (node, lang) => {
    if (typeof node === 'string') texts[lang].push(node);
    else if (node && typeof node === 'object') Object.values(node).forEach((v) => collect(v, lang));
  };
  collect(en, 'en');
  collect(nl, 'nl');
  const manifest = (node) => {
    if (Array.isArray(node)) node.forEach(manifest);
    else if (node && typeof node === 'object') {
      if (typeof node.en === 'string') texts.en.push(node.en);
      if (typeof node.nl === 'string') texts.nl.push(node.nl);
      Object.values(node).forEach(manifest);
    }
  };
  [...files('.homeycompose', /\.json$/), ...files('drivers', /\.compose\.json$/), ...files('widgets', /\.compose\.json$/)]
    .forEach((f) => manifest(JSON.parse(read(f))));
  texts.en.push(read('README.txt'));
  texts.nl.push(read('README.nl.txt'));
  assert.deepEqual(texts.en.filter((t) => /\bdevices?\b/i.test(t)), []);
  assert.deepEqual(texts.nl.filter((t) => /toestel|apparaat/i.test(t)), []);
  assert.match(en.errors.login_unsupported, /unexpected way/);
  assert.match(en.errors.login_two_step, /two-step/);
  assert.doesNotMatch(en.errors.login_unsupported, /two-step/);
});

/** Every Dutch text the app shows: the locale file, the Flow cards, capabilities, settings and the store text. */
function dutchTexts() {
  const texts = [];
  const walk = (node, inNl) => {
    if (typeof node === 'string') {
      if (inNl) texts.push(node);
      return;
    }
    if (Array.isArray(node)) node.forEach((x) => walk(x, inNl));
    else if (node && typeof node === 'object') Object.entries(node).forEach(([k, v]) => walk(v, inNl || k === 'nl'));
  };
  walk(JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', 'nl.json'), 'utf8')), true);
  const composeFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return composeFiles(full);
    return e.name.endsWith('.json') ? [full] : [];
  });
  for (const file of [...composeFiles(path.join(ROOT, '.homeycompose')), ...composeFiles(path.join(ROOT, 'drivers', 'wpu')), ...composeFiles(path.join(ROOT, 'widgets'))]) {
    walk(JSON.parse(fs.readFileSync(file, 'utf8')), false);
  }
  texts.push(fs.readFileSync(path.join(ROOT, 'README.nl.txt'), 'utf8'));
  return texts;
}

test('the Dutch texts are standard Dutch, read alike in the Netherlands and Flanders: inloggen throughout, no Flemish words', () => {
  const flemish = /aanmeld|aangemeld|aanvaard|zonet|\d u geleden|\} u geleden/i;
  assert.deepEqual(dutchTexts().filter((text) => flemish.test(text)), []);
});

test('Dutch numbers and dates use the standard Dutch locale, not the Belgian one', () => {
  const nl = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', 'nl.json'), 'utf8'));
  assert.equal(nl.widgets.locale, 'nl');
  assert.equal(formatTime(Date.parse('2026-12-14T10:05:00Z'), 'Europe/Brussels', 'nl'),
    new Intl.DateTimeFormat('nl', {
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Europe/Brussels',
    }).format(Date.parse('2026-12-14T10:05:00Z')));
});

test('each problem area has a name in both languages', () => {
  for (const lang of ['en', 'nl']) {
    const { areas } = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', `${lang}.json`), 'utf8')).settings;
    assert.deepEqual(Object.keys(areas).sort(), ['config', 'faults', 'history', 'live', 'login'], lang);
  }
});

test('the data problem card points at the status page, not at a file in a repository', () => {
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, '.homeycompose', 'flow', 'triggers', 'data_problem.json'), 'utf8'));
  for (const hint of Object.values(card.hint)) assert.doesNotMatch(hint, /\.md\b|repositor|docs\//i);
});

test('the store texts follow Athom\'s guideline 1.3: plain prose in one or two paragraphs of 80 to 120 words, saying the app is unofficial', () => {
  for (const [file, unofficial] of [['README.txt', /\bunofficial\b/], ['README.nl.txt', /\bonofficiële\b/]]) {
    const text = read(file).trim();
    const paragraphs = text.split(/\n\s*\n/);
    const words = text.split(/\s+/).length;
    assert.ok(paragraphs.length <= 2, `${file}: ${paragraphs.length} paragraphs`);
    assert.ok(words >= 80 && words <= 120, `${file}: ${words} words`);
    assert.deepEqual(text.split('\n').filter((line) => /^\s*([-*•#>]|\d+\.)\s/.test(line)), [], `${file}: a list or heading line`);
    assert.doesNotMatch(text, /https?:|www\.|\b[\w-]+\.(nl|com|be|org)\b|[*_`#[\]]/, `${file}: a URL or Markdown`);
    assert.match(text, unofficial, file);
  }
});
