'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
/** Every language the app speaks, with Homey's own words for the menu that a text sends the user to. */
const LANGUAGES = {
  en: 'Settings, Repair', nl: 'Instellingen, Repareren', de: 'Einstellungen, Reparieren', fr: 'Paramètres, Réparer', es: 'Ajustes, Reparar',
};
const CODES = Object.keys(LANGUAGES);

const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const manifests = ['.homeychangelog.json', ...['.homeycompose', 'drivers', 'widgets'].flatMap((dir) => fs
  .readdirSync(path.join(ROOT, dir), { recursive: true }).map(String)
  .filter((file) => file.endsWith('.json')).map((file) => path.join(dir, file)))];

/** Every text as `{ where, en, nl, … }`, from the manifests and the locale files alike. */
function collect() {
  const texts = [];
  const walk = (node, where) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.en === 'string' || Array.isArray(node.en)) texts.push({ where, ...node });
    else Object.entries(node).forEach(([key, child]) => walk(child, `${where} ${key}`));
  };
  manifests.forEach((file) => walk(JSON.parse(read(file)), file));
  const merge = (nodes, where) => {
    const keys = [...new Set(Object.values(nodes).flatMap((node) => Object.keys(node || {})))];
    for (const key of keys) {
      const children = Object.fromEntries(CODES.map((code) => [code, nodes[code]?.[key]]));
      if (Object.values(children).some((child) => child && typeof child === 'object')) merge(children, `${where} ${key}`);
      else texts.push({ where: `${where} ${key}`, ...children });
    }
  };
  merge(Object.fromEntries(CODES.map((code) => [code, JSON.parse(read(`locales/${code}.json`))])), 'locales');
  return texts;
}

const TEXTS = collect();
const plain = TEXTS.filter((text) => typeof text.en === 'string');

test('the app speaks the same languages everywhere: locale files, store texts and every text in the manifests', () => {
  assert.deepEqual(fs.readdirSync(path.join(ROOT, 'locales')).sort(), CODES.map((code) => `${code}.json`).sort());
  assert.deepEqual(fs.readdirSync(ROOT).filter((file) => /^README.*\.txt$/.test(file)).sort(),
    CODES.map((code) => (code === 'en' ? 'README.txt' : `README.${code}.txt`)).sort());
  for (const { where, ...text } of TEXTS) {
    assert.deepEqual(Object.keys(text).sort(), [...CODES].sort(), where);
    for (const code of CODES) assert.ok(typeof text[code] === 'string' ? text[code].trim() : text[code]?.length, `${where}: ${code} is empty`);
  }
});

test('a translation keeps the placeholders, arguments and the one choice of a condition', () => {
  const marks = (text) => (text.match(/__\w+__|\[\[\w+\]\]|(?<!\{)\{\w+\}/g) || []).sort();
  const choices = (text) => (text.match(/!\{\{[^{}|]*\|[^{}|]*\}\}/g) || []).length;
  for (const { where, ...text } of plain) {
    for (const code of CODES) {
      assert.deepEqual(marks(text[code]), marks(text.en), `${where}: ${code}`);
      assert.equal(choices(text[code]), choices(text.en), `${where}: ${code}`);
      assert.equal((text[code].match(/\{\{/g) || []).length, choices(text[code]), `${where}: ${code} has a broken choice`);
    }
  }
});

test('a text that sends the user to Repair uses the words Homey shows in that language', () => {
  const guides = plain.filter((text) => text.en.includes(LANGUAGES.en));
  assert.ok(guides.length > 0);
  for (const { where, ...text } of guides) {
    for (const code of CODES) assert.ok(text[code].includes(LANGUAGES[code]), `${where}: ${code}`);
  }
});

test('a name in quotation marks is a text the user can find', () => {
  const quotes = { de: /„([^“]+)“/g, fr: /«\u00a0([^»]+)\u00a0»/g, es: /«([^»]+)»/g };
  for (const [code, quote] of Object.entries(quotes)) {
    const known = new Set(plain.map((text) => text[code]));
    for (const { where, ...text } of plain) {
      for (const [, name] of text[code].matchAll(quote)) assert.ok(known.has(name), `${where}: ${code} names "${name}"`);
    }
  }
});

test('French has a non-breaking space before a colon and a semicolon and inside its quotation marks', () => {
  for (const [where, text] of [...plain.map((entry) => [entry.where, entry.fr]), ['README.fr.txt', read('README.fr.txt')]]) {
    assert.doesNotMatch(text, / [:;»]|« |[^\s\d/][;»]|[a-zé]:(?!\/)/, where);
  }
});

test('the locale named for numbers and dates is one that Intl knows', () => {
  for (const { where, ...text } of plain.filter((entry) => / locale$/.test(entry.where))) {
    for (const code of CODES) {
      assert.equal(new Intl.DateTimeFormat(text[code]).resolvedOptions().locale.split('-')[0], code, where);
    }
  }
});
