'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const json = (file) => JSON.parse(read(file));
const VERSION = json('.homeycompose/app.json').version;

test('every file that names the app version names the same one', () => {
  assert.equal(json('app.json').version, VERSION, 'app.json: run homey app validate');
  assert.equal(json('package.json').version, VERSION, 'package.json: npm version --no-git-tag-version');
  const lock = json('package-lock.json');
  assert.equal(lock.version, VERSION, 'package-lock.json');
  assert.equal(lock.packages[''].version, VERSION, 'package-lock.json, packages[""]');
});

test('the app version has a store changelog entry in English and Dutch, and CHANGELOG.md repeats every entry', () => {
  const store = json('.homeychangelog.json');
  assert.ok(store[VERSION] && store[VERSION].en && store[VERSION].nl, `.homeychangelog.json has no en and nl entry for ${VERSION}`);
  const sections = new Map(
    [...read('CHANGELOG.md').matchAll(/^## (\S+)\n\n([\s\S]*?)(?=\n## |$(?![\s\S]))/gm)].map((m) => [m[1], m[2].trim()]),
  );
  assert.equal([...sections.keys()][0], VERSION, 'the first ## heading of CHANGELOG.md');
  for (const [version, entry] of Object.entries(store)) {
    assert.equal(sections.get(version), entry.en.trim(), `CHANGELOG.md, ## ${version}`);
  }
});

test('both workflows pin the same Homey CLI', () => {
  const pins = ['ci.yml', 'publish.yml'].map((file) => {
    const found = [...read(`.github/workflows/${file}`).matchAll(/HOMEY_CLI: homey@(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
    assert.equal(found.length, 1, `${file} pins HOMEY_CLI once`);
    return found[0];
  });
  assert.equal(pins[0], pins[1], 'ci.yml and publish.yml pin the same Homey CLI');
});
