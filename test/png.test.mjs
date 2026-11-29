// The trophy picture shrinker: PNG decoding (every filter and pixel layout),
// the averaging, the encoder, and the cases left alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { decodePng, encodePng, resize, shrinkPng } from '../server/trophies/png.js';
import { Shrinker } from '../server/trophies/shrinker.js';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// A PNG written without the module under test. Row y uses filter y % 5, so
// decoding meets all five. `samples` holds every channel of every pixel.
function makePng({ width, height, colorType, depth = 8, samples, palette, transparency, interlace = 0, extra = [] }) {
  const channels = CHANNELS[colorType];
  const bits = channels * depth;
  const stride = Math.ceil((width * bits) / 8);
  const step = Math.max(1, bits >> 3);
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(stride);
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < channels; c++) {
        const value = samples[(y * width + x) * channels + c];
        if (depth === 16) row.writeUInt16BE(value, (x * channels + c) * 2);
        else if (depth === 8) row[x * channels + c] = value;
        else row[(x * depth) >> 3] |= value << (8 - depth - ((x * depth) & 7));
      }
    }
    rows.push(row);
  }
  const data = [];
  rows.forEach((row, y) => {
    const prior = y ? rows[y - 1] : Buffer.alloc(stride);
    const filter = y % 5;
    const out = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= step ? row[i - step] : 0;
      const corner = i >= step ? prior[i - step] : 0;
      const predicted = [0, left, prior[i], (left + prior[i]) >> 1, paeth(left, prior[i], corner)][filter];
      out[i] = (row[i] - predicted) & 0xff;
    }
    data.push(Buffer.from([filter]), out);
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = colorType;
  header[12] = interlace;
  const chunks = [chunk('IHDR', header), ...extra.map(([type, body]) => chunk(type, body))];
  if (palette) chunks.push(chunk('PLTE', Buffer.from(palette)));
  if (transparency) chunks.push(chunk('tRNS', Buffer.from(transparency)));
  chunks.push(chunk('IDAT', zlib.deflateSync(Buffer.concat(data))), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat([SIGNATURE, ...chunks]);
}

// Deterministic noise, so every filter has real work to do.
const noise = (n, seed) => Array.from({ length: n }, (_, i) => ((i * 2654435761 + seed * 40503) >>> 7) & 0xff);

function chunkTypes(png) {
  const types = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) types.push(png.toString('latin1', at + 4, at + 8));
  return types;
}

test('decodes 8-bit RGB and RGBA through all five filters', async () => {
  const rgb = noise(37 * 11 * 3, 1);
  const decoded = await decodePng(makePng({ width: 37, height: 11, colorType: 2, samples: rgb }));
  assert.deepEqual([decoded.width, decoded.height], [37, 11]);
  for (let p = 0; p < 37 * 11; p++) {
    assert.deepEqual([...decoded.rgba.subarray(p * 4, p * 4 + 4)], [rgb[p * 3], rgb[p * 3 + 1], rgb[p * 3 + 2], 255], `RGB pixel ${p}`);
  }
  const rgba = noise(29 * 10 * 4, 2);
  const withAlpha = await decodePng(makePng({ width: 29, height: 10, colorType: 6, samples: rgba }));
  assert.deepEqual([...withAlpha.rgba], rgba);
});

test('decodes grey, grey with alpha, 16-bit samples and a transparent colour key', async () => {
  const grey = noise(9 * 6, 3);
  const g = await decodePng(makePng({ width: 9, height: 6, colorType: 0, samples: grey }));
  assert.deepEqual([...g.rgba.subarray(0, 8)], [grey[0], grey[0], grey[0], 255, grey[1], grey[1], grey[1], 255]);

  const wide = [0x1234, 0xff00, 0xabcd, 0x0001]; // grey + alpha, 16-bit: the high bytes are kept
  const ga = await decodePng(makePng({ width: 2, height: 1, colorType: 4, depth: 16, samples: wide }));
  assert.deepEqual([...ga.rgba], [0x12, 0x12, 0x12, 0xff, 0xab, 0xab, 0xab, 0x00]);

  const keyed = [10, 20, 30, 40, 50, 60]; // two RGB pixels, the second is the transparent colour
  const k = await decodePng(makePng({ width: 2, height: 1, colorType: 2, samples: keyed, transparency: [0, 40, 0, 50, 0, 60] }));
  assert.deepEqual([...k.rgba], [10, 20, 30, 255, 40, 50, 60, 0]);
});

test('decodes palette pictures at 1, 2, 4 and 8 bits, with palette transparency', async () => {
  for (const depth of [1, 2, 4, 8]) {
    const colours = 1 << Math.min(depth, 4);
    const palette = Array.from({ length: colours * 3 }, (_, i) => (i * 37) & 0xff);
    const indices = Array.from({ length: 13 * 3 }, (_, i) => (i * 5) % colours);
    const decoded = await decodePng(makePng({ width: 13, height: 3, colorType: 3, depth, samples: indices, palette, transparency: [7] }));
    indices.forEach((index, p) => {
      const expected = [palette[index * 3], palette[index * 3 + 1], palette[index * 3 + 2], index === 0 ? 7 : 255];
      assert.deepEqual([...decoded.rgba.subarray(p * 4, p * 4 + 4)], expected, `${depth}-bit pixel ${p}`);
    });
  }
});

test('shrinks 512 to 128 by averaging, weighting colour by alpha', async () => {
  const size = 512;
  const samples = new Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      const block = (y >> 2) * 128 + (x >> 2);
      if (block === 0) {
        // Half opaque red, half fully transparent green: the green must not show.
        const red = (x & 3) < 2;
        samples[o] = red ? 255 : 0; samples[o + 1] = red ? 0 : 255; samples[o + 2] = 0; samples[o + 3] = red ? 255 : 0;
      } else {
        samples[o] = block & 0xff; samples[o + 1] = (block >> 8) & 0xff; samples[o + 2] = 200; samples[o + 3] = 255;
      }
    }
  }
  const png = makePng({ width: size, height: size, colorType: 6, samples });
  const small = await shrinkPng(png, 128);
  assert.ok(small.length < png.length);
  assert.equal(small[25], 6, 'RGBA, since one pixel is not opaque');
  const decoded = await decodePng(small);
  assert.deepEqual([decoded.width, decoded.height], [128, 128]);
  assert.deepEqual([...decoded.rgba.subarray(0, 4)], [255, 0, 0, 128]);
  for (const block of [1, 129, 5000, 16383]) {
    assert.deepEqual([...decoded.rgba.subarray(block * 4, block * 4 + 4)], [block & 0xff, (block >> 8) & 0xff, 200, 255], `block ${block}`);
  }
});

test('shrinks by fractions of a pixel when sizes do not divide', () => {
  // Columns 0, 90, 180 repeating, 3 -> 2 (each target pixel covers 1.5 source pixels).
  const width = 6;
  const rgba = new Uint8Array(width * 4);
  [0, 90, 180, 0, 90, 180].forEach((value, x) => rgba.set([value, value, value, 255], x * 4));
  const out = resize({ width, height: 1, rgba }, 4, 1);
  assert.deepEqual([...out], [30, 30, 30, 255, 150, 150, 150, 255, 30, 30, 30, 255, 150, 150, 150, 255]);
});

test('non-square pictures keep their shape; opaque ones become RGB with their colour chunks', async () => {
  const gamma = Buffer.alloc(4);
  gamma.writeUInt32BE(45455);
  const gradient = [];
  for (let y = 0; y < 150; y++) for (let x = 0; x < 300; x++) gradient.push(x & 0xff, y, (x + y) & 0xff, 255);
  const png = makePng({ width: 300, height: 150, colorType: 6, samples: gradient, extra: [['gAMA', gamma], ['tEXt', Buffer.from('Comment\0hello')]] });
  const small = await shrinkPng(png, 128);
  const decoded = await decodePng(small);
  assert.deepEqual([decoded.width, decoded.height], [128, 64]);
  assert.equal(small[25], 2, 'RGB, since every pixel is opaque');
  assert.deepEqual(chunkTypes(small), ['IHDR', 'gAMA', 'IDAT', 'IEND']);
});

test('pictures that cannot or need not be shrunk come back unchanged', async () => {
  const notPng = Buffer.from('hello, not a picture');
  assert.equal(await shrinkPng(notPng, 128), notPng);
  const smallEnough = makePng({ width: 100, height: 100, colorType: 2, samples: noise(100 * 100 * 3, 5) });
  assert.equal(await shrinkPng(smallEnough, 128), smallEnough);
  const interlaced = makePng({ width: 300, height: 300, colorType: 2, samples: noise(300 * 300 * 3, 6), interlace: 1 });
  assert.equal(await shrinkPng(interlaced, 128), interlaced);
  const broken = Buffer.from(smallEnough);
  broken.writeUInt32BE(5000, 0x21); // IDAT length past the end
  assert.equal(await shrinkPng(broken, 64), broken);
});

test('the encoder round-trips exact pixels', async () => {
  const rgba = Uint8Array.from(noise(23 * 17 * 4, 7));
  const decoded = await decodePng(await encodePng(23, 17, rgba));
  assert.deepEqual([...decoded.rgba], [...rgba]);
});

test('worker threads give the same pictures as the main thread', async (t) => {
  const shrinker = new Shrinker({ threads: 2 });
  t.after(() => shrinker.close());
  const pngs = [1, 2, 3].map((seed) => makePng({ width: 256, height: 256, colorType: 2, samples: noise(256 * 256 * 3, seed) }));
  const results = await Promise.all(pngs.map((png) => shrinker.shrink(png, 64)));
  for (const [i, png] of pngs.entries()) assert.deepEqual(results[i], await shrinkPng(png, 64));
  const notPng = Buffer.from('nope');
  assert.deepEqual(await shrinker.shrink(notPng, 64), notPng);
});
