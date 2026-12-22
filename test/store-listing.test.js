'use strict';

/* What Athom's App Store guidelines ask of the images (1.4), Flow titles (1.9) and widget previews (1.10). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const RGBA = 6;

/** Size, colour type and top left pixel of a PNG (its first pixel is stored unfiltered: it has no neighbours). */
function png(file) {
  const data = fs.readFileSync(path.join(ROOT, file));
  const chunks = [];
  for (let at = 8; at < data.length;) {
    const length = data.readUInt32BE(at);
    chunks.push({ type: data.toString('latin1', at + 4, at + 8), body: data.subarray(at + 8, at + 8 + length) });
    at += length + 12;
  }
  const pixels = zlib.inflateSync(Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.body)));
  const [{ body: head }] = chunks;
  return {
    size: [head.readUInt32BE(0), head.readUInt32BE(4)], colourType: head[9], corner: [...pixels.subarray(1, 5)], types: chunks.map((c) => c.type),
  };
}

test('the app and driver images have the sizes the App Store asks, the driver image is on white, and none carries metadata', () => {
  const sizes = {
    'assets/images': { small: [250, 175], large: [500, 350], xlarge: [1000, 700] },
    'drivers/wpu/assets/images': { small: [75, 75], large: [500, 500], xlarge: [1000, 1000] },
  };
  for (const [dir, files] of Object.entries(sizes)) {
    for (const [name, size] of Object.entries(files)) {
      const image = png(`${dir}/${name}.png`);
      assert.deepEqual(image.size, size, `${dir}/${name}.png`);
      if (dir.startsWith('drivers')) assert.deepEqual(image.corner.slice(0, 3), [255, 255, 255], `${dir}/${name}.png`);
      assert.deepEqual(image.types.filter((t) => ['eXIf', 'tEXt', 'iTXt', 'zTXt'].includes(t)), [], `${dir}/${name}.png`);
    }
  }
});

test('every widget has a light and a dark preview of 1024 x 1024 on a transparent background', () => {
  for (const widget of fs.readdirSync(path.join(ROOT, 'widgets'))) {
    for (const theme of ['light', 'dark']) {
      const file = `widgets/${widget}/preview-${theme}.png`;
      const image = png(file);
      assert.deepEqual(image.size, [1024, 1024], file);
      assert.equal(image.colourType, RGBA, file);
      assert.equal(image.corner[3], 0, `${file}: the corner is transparent`);
    }
  }
});

test('Flow card titles name no brand or device and use no parentheses', () => {
  const { flow } = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  for (const card of Object.values(flow).flat()) {
    for (const title of [...Object.values(card.title), ...Object.values(card.titleFormatted || {})]) {
      assert.doesNotMatch(title, /itho|daalderop|wpu|[()]/i, card.id);
    }
  }
});

test('the app and the heat pump have different icons (guideline 1.5)', () => {
  const icon = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
  assert.notEqual(icon('assets/icon.svg'), icon('drivers/wpu/assets/icon.svg'));
});
