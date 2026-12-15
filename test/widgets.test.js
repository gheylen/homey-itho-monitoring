'use strict';

/* The dashboard widgets: legible and undistorted at any size and in both themes. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { widgetPayload } = require('../lib/widgets');

const ROOT = path.join(__dirname, '..');
const widgetHtml = (name) => fs.readFileSync(path.join(ROOT, 'widgets', name, 'public', 'index.html'), 'utf8');

/** WCAG 2 contrast ratio of two #rrggbb colours. */
function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const snapAt = (top) => ({ values: { 'measure_temperature.tank_top': top, 'measure_temperature.tank_bottom': top }, available: true });

test('the tank temperatures and labels keep at least 4.5:1 contrast on their fill at every temperature, light and dark', () => {
  let worst = Infinity;
  for (const top of [null, ...Array.from({ length: 201 }, (_, i) => -10 + i * 0.5)]) {
    const payload = widgetPayload('status', snapAt(top));
    for (const shade of [payload.tankTopShade, payload.tankBottomShade]) {
      for (const theme of ['light', 'dark']) worst = Math.min(worst, contrast(shade[theme].fill, shade[theme].text));
    }
  }
  process.stdout.write(`# lowest tank contrast: ${worst.toFixed(2)}:1\n`);
  assert.ok(worst >= 4.5, `${worst.toFixed(2)}:1`);
  // the widget paints those colours, at full strength
  const html = widgetHtml('status');
  assert.match(html, /tankTopShade/);
  assert.doesNotMatch(html, /fill-opacity/);
});

test('the energy chart is drawn at its real width: no stretched text or oval dots', () => {
  const html = widgetHtml('energy');
  assert.doesNotMatch(html, /preserveAspectRatio="none"/);
  assert.match(html, /getBoundingClientRect\(\)\.width/);
  assert.match(html, /setAttribute\('viewBox'/);
  assert.match(html, /addEventListener\('resize'/);
});
