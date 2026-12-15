'use strict';

/*
 * The code keeps no dead weight: what a lib module exports, the app itself
 * uses (lib/, drivers/, app.js, api.js, widgets/); a use by a test or a
 * script alone does not count.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '.git', '.homeybuild']);

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (SKIP.has(e.name)) return [];
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return jsFiles(full);
    return e.name.endsWith('.js') ? [full] : [];
  });
}

/** Exported only for unit tests or scripts/probe.js: the app reaches each through its own module, which uses it. */
const TEST_SEAMS = new Set([
  'config.js: CONFIG_URL', 'config.js: parseConfig', 'energy.js: PERIODS', 'energy.js: buildSamples', 'energy.js: energySteps',
  'events.js: EVENTS_MAX', 'events.js: EVENTS_MAX_BYTES', 'faults.js: parseFaultCode', 'faults.js: isEpisodeStart',
  'history.js: YEAR_MINUTES', 'history.js: utcDayStart', 'history.js: emptyHistory', 'history.js: kwhPointsFromReport',
  'hotwater.js: inWindow', 'hotwater.js: windowDay', 'jwt.js: looksLikeJwt', 'login.js: extractJsonVar',
  'login.js: parseSignInPage', 'login.js: parseFormPost', 'metrics.js: acceptCumulative', 'signing.js: bodyHash',
  'signing.js: signingMessage',
]);

test('every export of a lib module is used by the app; one that only tests or scripts use is a listed seam its module uses', () => {
  const files = jsFiles(ROOT);
  const app = files.filter((f) => !/^(test|scripts)\//.test(path.relative(ROOT, f)));
  const sources = new Map(app.map((f) => [f, fs.readFileSync(f, 'utf8')]));
  const unused = [];
  for (const file of files.filter((f) => path.dirname(f) === path.join(ROOT, 'lib'))) {
    const own = sources.get(file).slice(0, sources.get(file).lastIndexOf('module.exports'));
    // eslint-disable-next-line global-require, import/no-dynamic-require
    for (const name of Object.keys(require(file))) {
      const word = new RegExp(`\\b${name}\\b`, 'g');
      const label = `${path.basename(file)}: ${name}`;
      if ([...sources].some(([other, src]) => other !== file && src.match(word))) continue;
      if (!TEST_SEAMS.has(label)) unused.push(label);
      else if ((own.match(word) || []).length < 2) unused.push(`${label} (a seam its own module no longer uses)`);
    }
  }
  assert.deepEqual(unused, []);
});
