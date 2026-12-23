'use strict';
// Draws icon.ico: a clock whose hands, at eight minutes past ten, form a check mark.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZES = [16, 20, 24, 32, 40, 48, 64, 256];
const RIM = [242, 184, 75];
const FACE = [30, 46, 86];
const HANDS = [255, 255, 255];

// Distance from a point to the segment a-b, for lines with round ends.
function toSegment(x, y, [ax, ay], [bx, by]) {
  const [dx, dy] = [bx - ax, by - ay];
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

// Coordinates go from -1 to 1. Small sizes get a thicker drawing without hour marks, which would only blur.
function colorAt(x, y, size) {
  const small = size <= 24;
  const radius = Math.hypot(x, y);
  if (radius > 0.98) return null;
  if (radius > (small ? 0.78 : 0.82)) return RIM;
  const [pivot, hour, minute] = [[-0.03, 0.22], [-0.38, -0.13], [0.42, -0.42]];
  const half = small ? 0.135 : 0.105;
  if (size >= 48 && Math.hypot(x - pivot[0], y - pivot[1]) < 0.05) return RIM;
  if (Math.min(toSegment(x, y, pivot, hour), toSegment(x, y, pivot, minute)) < half) return HANDS;
  if (!small) {
    const mark = [[0, -1], [1, 0], [0, 1], [-1, 0]].some(([mx, my]) => toSegment(x, y, [mx * 0.62, my * 0.62], [mx * 0.7, my * 0.7]) < 0.04);
    if (mark) return RIM;
  }
  return FACE;
}

// RGBA rows from the top, averaging several samples per pixel.
function draw(size) {
  const samples = size === 256 ? 4 : 16;
  const pixels = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const sum = [0, 0, 0];
      let hits = 0;
      for (let i = 0; i < samples * samples; i++) {
        const x = (column + (i % samples + 0.5) / samples) / size * 2 - 1;
        const y = (row + (Math.floor(i / samples) + 0.5) / samples) / size * 2 - 1;
        const color = colorAt(x, y, size);
        if (!color) continue;
        hits++;
        color.forEach((value, channel) => { sum[channel] += value; });
      }
      if (!hits) continue;
      const at = (row * size + column) * 4;
      sum.forEach((value, channel) => { pixels[at + channel] = Math.round(value / hits); });
      pixels[at + 3] = Math.round(hits / (samples * samples) * 255);
    }
  }
  return pixels;
}

function bitmap(size, pixels) {
  const maskRow = Math.ceil(size / 32) * 4; // the transparency mask is unused but required
  const out = Buffer.alloc(40 + size * size * 4 + maskRow * size);
  out.writeUInt32LE(40, 0);
  out.writeInt32LE(size, 4);
  out.writeInt32LE(size * 2, 8);
  out.writeUInt16LE(1, 12);
  out.writeUInt16LE(32, 14);
  out.writeUInt32LE(size * size * 4, 20);
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const from = (row * size + column) * 4;
      const [r, g, b, a] = pixels.subarray(from, from + 4);
      out.set([b, g, r, a], 40 + ((size - 1 - row) * size + column) * 4);
    }
  }
  return out;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc(body), body.length + 4);
  return out;
}

// zlib.crc32 needs a newer Node than the app does.
function crc(bytes) {
  let value = ~0;
  for (const byte of bytes) {
    value ^= byte;
    for (let i = 0; i < 8; i++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  return ~value >>> 0;
}

function png(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6], 8); // 8 bits per channel, RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let row = 0; row < size; row++) pixels.copy(rows, row * (size * 4 + 1) + 1, row * size * 4, (row + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ]);
}

function buildIcon() {
  const images = SIZES.map(size => (size === 256 ? png : bitmap)(size, draw(size)));
  const header = Buffer.alloc(6 + SIZES.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(SIZES.length, 4);
  let offset = header.length;
  images.forEach((image, i) => {
    const at = 6 + i * 16;
    header[at] = header[at + 1] = SIZES[i] % 256; // 0 means 256
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(image.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += image.length;
  });
  return Buffer.concat([header, ...images]);
}

if (require.main === module) fs.writeFileSync(path.join(__dirname, '..', 'icon.ico'), buildIcon());

module.exports = { buildIcon, draw, png, SIZES };
