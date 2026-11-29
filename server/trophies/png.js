// Shrinks PNG pictures without dependencies. The console keeps trophy
// pictures at 512x512, while the UI shows them at 56-96 px.
//
// Reads non-interlaced PNGs: grey, RGB, grey + alpha and RGBA at 8 or 16 bits,
// and palette pictures at 1, 2, 4 or 8 bits. Anything else is kept as it is.
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const inflate = promisify(zlib.inflate);
const deflate = promisify(zlib.deflate);
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// Copied to the small picture so it shows the same colours.
const COLOUR_CHUNKS = new Set(['iCCP', 'sRGB', 'gAMA', 'cHRM']);
const MAX_PIXELS = 4096 * 4096;

function chunksOf(png) {
  if (png.length < 8 || !png.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG');
  const chunks = [];
  for (let at = 8; at + 12 <= png.length;) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    if (at + 12 + length > png.length) throw new Error('Truncated PNG');
    chunks.push({ type, data: png.subarray(at + 8, at + 8 + length) });
    at += 12 + length;
    if (type === 'IEND') break;
  }
  return chunks;
}

// -> { width, height, rgba (8 bits per channel, not premultiplied), colour (chunks) }
export async function decodePng(png) {
  const chunks = chunksOf(png);
  const header = chunks[0]?.type === 'IHDR' && chunks[0].data.length >= 13 ? chunks[0].data : null;
  if (!header) throw new Error('PNG has no header');
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [depth, colorType, compression, filterMethod, interlace] = header.subarray(8, 13);
  const channels = CHANNELS[colorType];
  const depths = colorType === 3 ? [1, 2, 4, 8] : [8, 16];
  if (!channels || !depths.includes(depth) || compression || filterMethod || interlace) throw new Error('Unsupported PNG layout');
  if (!width || !height || width * height > MAX_PIXELS) throw new Error('Unsupported PNG size');
  const bits = channels * depth;
  const stride = Math.ceil((width * bits) / 8);
  const expected = height * (stride + 1);
  const idat = Buffer.concat(chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data));
  const raw = await inflate(idat, { maxOutputLength: expected + 4096 });
  if (raw.length < expected) throw new Error('PNG data is short');
  const data = unfilter(raw, height, stride, Math.max(1, bits >> 3));
  const rgba = toRgba(data, { width, height, depth, colorType, channels, stride }, chunks);
  return { width, height, rgba, colour: chunks.filter((chunk) => COLOUR_CHUNKS.has(chunk.type)) };
}

function paeth(left, above, corner) {
  const estimate = left + above - corner;
  const toLeft = Math.abs(estimate - left);
  const toAbove = Math.abs(estimate - above);
  const toCorner = Math.abs(estimate - corner);
  return toLeft <= toAbove && toLeft <= toCorner ? left : toAbove <= toCorner ? above : corner;
}

function unfilter(raw, height, stride, step) {
  const out = Buffer.alloc(height * stride);
  const none = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const from = y * (stride + 1) + 1;
    const row = y * stride;
    const prior = y ? out.subarray(row - stride, row) : none;
    // Uint8 stores wrap at 256, which is the arithmetic PNG filters use. The
    // first `step` bytes of a row have no left neighbour.
    switch (filter) {
      case 0:
        raw.copy(out, row, from, from + stride);
        break;
      case 1:
        for (let i = 0; i < step; i++) out[row + i] = raw[from + i];
        for (let i = step; i < stride; i++) out[row + i] = raw[from + i] + out[row + i - step];
        break;
      case 2:
        for (let i = 0; i < stride; i++) out[row + i] = raw[from + i] + prior[i];
        break;
      case 3:
        for (let i = 0; i < step; i++) out[row + i] = raw[from + i] + (prior[i] >> 1);
        for (let i = step; i < stride; i++) out[row + i] = raw[from + i] + ((out[row + i - step] + prior[i]) >> 1);
        break;
      case 4:
        for (let i = 0; i < step; i++) out[row + i] = raw[from + i] + prior[i];
        for (let i = step; i < stride; i++) {
          const left = out[row + i - step];
          const above = prior[i];
          const corner = prior[i - step];
          const toLeft = Math.abs(above - corner);
          const toAbove = Math.abs(left - corner);
          const toCorner = Math.abs(left + above - 2 * corner);
          out[row + i] = raw[from + i] + (toLeft <= toAbove && toLeft <= toCorner ? left : toAbove <= toCorner ? above : corner);
        }
        break;
      default:
        throw new Error('Unknown PNG filter');
    }
  }
  return out;
}

function toRgba(data, { width, height, depth, colorType, channels, stride }, chunks) {
  // 8-bit RGBA rows are already the layout wanted (the console's usual one).
  if (colorType === 6 && depth === 8) return data;
  const rgba = new Uint8Array(width * height * 4);
  const transparency = chunks.find((chunk) => chunk.type === 'tRNS')?.data;
  if (colorType === 3) {
    const palette = chunks.find((chunk) => chunk.type === 'PLTE')?.data;
    if (!palette) throw new Error('PNG has no palette');
    const mask = (1 << depth) - 1;
    for (let y = 0, p = 0; y < height; y++) {
      for (let x = 0; x < width; x++, p += 4) {
        const bit = x * depth;
        const index = (data[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & mask;
        if (index * 3 + 2 < palette.length) {
          rgba[p] = palette[index * 3];
          rgba[p + 1] = palette[index * 3 + 1];
          rgba[p + 2] = palette[index * 3 + 2];
        }
        rgba[p + 3] = transparency && index < transparency.length ? transparency[index] : 255;
      }
    }
    return rgba;
  }
  // 16-bit samples keep their high byte (the first one).
  const bytes = depth / 8;
  // Grey and RGB pictures can name one colour as transparent.
  const key = transparency && (colorType === 0 || colorType === 2) && transparency.length >= channels * 2
    ? Array.from({ length: channels }, (_, c) => transparency.readUInt16BE(c * 2))
    : null;
  // 8-bit RGB, the console's other layout.
  if (colorType === 2 && depth === 8 && !key) {
    for (let at = 0, p = 0; p < rgba.length; at += 3, p += 4) {
      rgba[p] = data[at];
      rgba[p + 1] = data[at + 1];
      rgba[p + 2] = data[at + 2];
      rgba[p + 3] = 255;
    }
    return rgba;
  }
  for (let y = 0, p = 0; y < height; y++) {
    let at = y * stride;
    for (let x = 0; x < width; x++, p += 4, at += channels * bytes) {
      if (channels <= 2) {
        rgba[p] = rgba[p + 1] = rgba[p + 2] = data[at];
        rgba[p + 3] = channels === 2 ? data[at + bytes] : 255;
      } else {
        rgba[p] = data[at];
        rgba[p + 1] = data[at + bytes];
        rgba[p + 2] = data[at + 2 * bytes];
        rgba[p + 3] = channels === 4 ? data[at + 3 * bytes] : 255;
      }
      if (key) {
        let same = true;
        for (let c = 0; c < channels && same; c++) same = (bytes === 2 ? data.readUInt16BE(at + c * 2) : data[at + c]) === key[c];
        if (same) rgba[p + 3] = 0;
      }
    }
  }
  return rgba;
}

// For each target pixel along one axis: the first source pixel it covers and
// how much of each covered source pixel counts.
function spans(from, to) {
  const scale = from / to;
  const result = [];
  for (let target = 0; target < to; target++) {
    const start = target * scale;
    const end = start + scale;
    const first = Math.floor(start);
    const weights = [];
    for (let source = first; source < Math.min(from, Math.ceil(end)); source++) {
      weights.push((Math.min(end, source + 1) - Math.max(start, source)) / scale);
    }
    result.push({ first, weights });
  }
  return result;
}

// Averages the source pixels under each target pixel, weighted by alpha so
// transparent pixels add no colour. Exported for the tests.
export function resize({ width, height, rgba }, newWidth, newHeight) {
  if (width % newWidth === 0 && height % newHeight === 0) return resizeWhole(width, rgba, newWidth, newHeight, width / newWidth, height / newHeight);
  const columns = spans(width, newWidth);
  const rows = spans(height, newHeight);
  const across = new Float64Array(newWidth * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < newWidth; x++) {
      const { first, weights } = columns[x];
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let k = 0; k < weights.length; k++) {
        const o = (y * width + first + k) * 4;
        const weight = rgba[o + 3] * weights[k];
        r += rgba[o] * weight;
        g += rgba[o + 1] * weight;
        b += rgba[o + 2] * weight;
        a += weight;
      }
      const o = (y * newWidth + x) * 4;
      across[o] = r; across[o + 1] = g; across[o + 2] = b; across[o + 3] = a;
    }
  }
  const out = new Uint8ClampedArray(newWidth * newHeight * 4);
  for (let y = 0; y < newHeight; y++) {
    const { first, weights } = rows[y];
    for (let x = 0; x < newWidth; x++) {
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let k = 0; k < weights.length; k++) {
        const o = ((first + k) * newWidth + x) * 4;
        r += across[o] * weights[k];
        g += across[o + 1] * weights[k];
        b += across[o + 2] * weights[k];
        a += across[o + 3] * weights[k];
      }
      const o = (y * newWidth + x) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round(a);
    }
  }
  return out;
}

// The same average when each target pixel covers whole source pixels
// (512 -> 128 covers 4x4), in integers.
function resizeWhole(width, rgba, newWidth, newHeight, across, down) {
  const out = new Uint8ClampedArray(newWidth * newHeight * 4);
  const count = across * down;
  for (let y = 0, o = 0; y < newHeight; y++) {
    for (let x = 0; x < newWidth; x++, o += 4) {
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let sy = y * down; sy < (y + 1) * down; sy++) {
        for (let s = (sy * width + x * across) * 4, end = s + across * 4; s < end; s += 4) {
          const alpha = rgba[s + 3];
          r += rgba[s] * alpha;
          g += rgba[s + 1] * alpha;
          b += rgba[s + 2] * alpha;
          a += alpha;
        }
      }
      if (a) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round(a / count);
    }
  }
  return out;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// Applies one PNG filter to a row (the reverse of unfilter). Values wrap at 256.
function filterRow(filter, line, prior, step, out) {
  const stride = line.length;
  switch (filter) {
    case 0:
      line.copy(out);
      break;
    case 1:
      for (let i = 0; i < step; i++) out[i] = line[i];
      for (let i = step; i < stride; i++) out[i] = line[i] - line[i - step];
      break;
    case 2:
      for (let i = 0; i < stride; i++) out[i] = line[i] - prior[i];
      break;
    case 3:
      for (let i = 0; i < step; i++) out[i] = line[i] - (prior[i] >> 1);
      for (let i = step; i < stride; i++) out[i] = line[i] - ((line[i - step] + prior[i]) >> 1);
      break;
    default:
      for (let i = 0; i < step; i++) out[i] = line[i] - prior[i];
      for (let i = step; i < stride; i++) out[i] = line[i] - paeth(line[i - step], prior[i], prior[i - step]);
  }
}

// 8-bit RGB, or RGBA when any pixel is not opaque. Each row gets the filter
// whose output has the smallest sum of absolute values (the usual heuristic).
export async function encodePng(width, height, rgba, colour = []) {
  let opaque = true;
  for (let i = 3; i < rgba.length && opaque; i += 4) opaque = rgba[i] === 255;
  const channels = opaque ? 3 : 4;
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  let prior = Buffer.alloc(stride);
  let line = Buffer.alloc(stride);
  const trials = Array.from({ length: 5 }, () => Buffer.alloc(stride));
  for (let y = 0; y < height; y++) {
    for (let x = 0, i = y * width * 4, j = 0; x < width; x++, i += 4) {
      line[j++] = rgba[i];
      line[j++] = rgba[i + 1];
      line[j++] = rgba[i + 2];
      if (!opaque) line[j++] = rgba[i + 3];
    }
    let best = 0;
    let bestCost = Infinity;
    for (let filter = 0; filter < 5; filter++) {
      const trial = trials[filter];
      filterRow(filter, line, prior, channels, trial);
      let cost = 0;
      for (let i = 0; i < stride; i++) cost += trial[i] < 128 ? trial[i] : 256 - trial[i];
      if (cost < bestCost) {
        bestCost = cost;
        best = filter;
      }
    }
    raw[y * (stride + 1)] = best;
    trials[best].copy(raw, y * (stride + 1) + 1);
    [prior, line] = [line, prior];
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = opaque ? 2 : 6;
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    ...colour.map((entry) => chunk(entry.type, entry.data)),
    chunk('IDAT', await deflate(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// A copy of `png` that fits in size x size. Returns `png` itself when it
// already fits, can't be read, or the copy would not be smaller.
export async function shrinkPng(png, size) {
  try {
    const image = await decodePng(png);
    if (image.width <= size && image.height <= size) return png;
    const scale = size / Math.max(image.width, image.height);
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const small = await encodePng(width, height, resize(image, width, height), image.colour);
    return small.length < png.length ? small : png;
  } catch {
    return png;
  }
}
