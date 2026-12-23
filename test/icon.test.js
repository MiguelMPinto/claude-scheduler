'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { buildIcon, SIZES } = require('../tools/make-icon');

function entries(ico) {
  return Array.from({ length: ico.readUInt16LE(4) }, (_, i) => {
    const at = 6 + i * 16;
    const [length, offset] = [ico.readUInt32LE(at + 8), ico.readUInt32LE(at + 12)];
    return { size: ico[at] || 256, bits: ico.readUInt16LE(at + 6), offset, data: ico.subarray(offset, offset + length) };
  });
}

// The compressed bytes can differ between Node versions, so the PNG is compared by its pixels.
function pngPixels(png) {
  const parts = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  return zlib.inflateSync(Buffer.concat(parts));
}

const committed = fs.readFileSync(path.join(__dirname, '..', 'icon.ico'));

test('the icon has every size that Windows asks for', () => {
  assert.deepEqual([committed.readUInt16LE(0), committed.readUInt16LE(2)], [0, 1]);
  const list = entries(committed);
  assert.deepEqual(list.map(entry => entry.size), [16, 20, 24, 32, 40, 48, 64, 256]);
  for (const { size, bits, data } of list) {
    assert.equal(bits, 32);
    if (size === 256) {
      assert.equal(data.toString('latin1', 1, 4), 'PNG');
      assert.equal(data.readUInt32BE(16), 256);
    } else {
      assert.deepEqual([data.readUInt32LE(0), data.readInt32LE(4), data.readInt32LE(8), data.readUInt16LE(14)], [40, size, size * 2, 32]);
    }
  }
  const last = list.at(-1);
  assert.equal(last.offset + last.data.length, committed.length);
});

test('the committed icon is what the script draws', () => {
  assert.deepEqual(buildIcon(), buildIcon());
  const [drawn, saved] = [entries(buildIcon()), entries(committed)];
  assert.deepEqual(drawn.map(entry => entry.size), SIZES);
  drawn.forEach(({ size, data }, i) => {
    const pixels = size === 256 ? pngPixels : bytes => bytes;
    assert.ok(pixels(data).equals(pixels(saved[i].data)), `${size} px`);
  });
});

test('the corners are transparent and the middle is not', () => {
  const { size, data } = entries(committed).find(entry => entry.size === 32);
  const alpha = (x, y) => data[40 + ((size - 1 - y) * size + x) * 4 + 3];
  assert.equal(alpha(0, 0), 0);
  assert.equal(alpha(31, 31), 0);
  assert.equal(alpha(16, 16), 255);
});
