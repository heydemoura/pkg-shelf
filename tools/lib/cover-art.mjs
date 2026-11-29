// SPDX-License-Identifier: GPL-3.0-or-later
//
// Procedural 512x512 cover art for fixture packages, with no dependencies:
// a tiny software rasteriser (signed-distance shapes on a float RGB canvas),
// a 5x7 dot-matrix wordmark and a PNG encoder on top of node:zlib.
//
// Every title gets its own scene and palette so a shelf of fixtures reads as
// a shelf of different games. Output is deterministic for a given spec.

import zlib from 'node:zlib';

export const COVER_SIZE = 512;
const W = COVER_SIZE;
const H = COVER_SIZE;

// ───────────────────────── PNG ─────────────────────────

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(data, zlib.crc32(head.subarray(4))) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** Encode 8-bit RGB pixels as a PNG, choosing the cheapest filter per scanline. */
export function encodePng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  const none = new Uint8Array(stride);
  const sub = new Uint8Array(stride);
  const upf = new Uint8Array(stride);
  const avg = new Uint8Array(stride);
  const pth = new Uint8Array(stride);
  const candidates = [none, sub, upf, avg, pth];
  const cost = (v) => (v < 128 ? v : 256 - v);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const up = row - stride;
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let s4 = 0;
    for (let i = 0; i < stride; i++) {
      const x = rgb[row + i];
      const a = i >= 3 ? rgb[row + i - 3] : 0;
      const b = y > 0 ? rgb[up + i] : 0;
      const c = y > 0 && i >= 3 ? rgb[up + i - 3] : 0;
      const p = a + b - c;
      const pa = p > a ? p - a : a - p;
      const pb = p > b ? p - b : b - p;
      const pc = p > c ? p - c : c - p;
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const v1 = (x - a) & 0xff;
      const v2 = (x - b) & 0xff;
      const v3 = (x - ((a + b) >> 1)) & 0xff;
      const v4 = (x - paeth) & 0xff;
      none[i] = x;
      sub[i] = v1;
      upf[i] = v2;
      avg[i] = v3;
      pth[i] = v4;
      s0 += cost(x);
      s1 += cost(v1);
      s2 += cost(v2);
      s3 += cost(v3);
      s4 += cost(v4);
    }
    const sums = [s0, s1, s2, s3, s4];
    let best = 0;
    for (let f = 1; f < 5; f++) if (sums[f] < sums[best]) best = f;
    raw[y * (stride + 1)] = best;
    raw.set(candidates[best], y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 4 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ───────────────────────── maths ─────────────────────────

function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

function randomSource(seed) {
  let a = hashString(String(seed)) || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (t) => t * t * (3 - 2 * t);

function hex(color) {
  const n = parseInt(color.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const mixColor = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

/** Colour at position t (0..1) along evenly or explicitly placed stops. */
function ramp(stops, t) {
  const n = stops.length;
  const at = (i) => (Array.isArray(stops[i][0]) ? stops[i] : [stops[i], i / (n - 1)]);
  if (t <= at(0)[1]) return at(0)[0];
  for (let i = 1; i < n; i++) {
    const [color, pos] = at(i);
    if (t <= pos) {
      const [prev, prevPos] = at(i - 1);
      return mixColor(prev, color, smooth((t - prevPos) / (pos - prevPos || 1)));
    }
  }
  return at(n - 1)[0];
}

/** Smooth 1-D value noise with a few octaves, 0..1. */
function noise1(rand, octaves = 4) {
  const tables = Array.from({ length: octaves }, () => Array.from({ length: 64 }, () => rand()));
  return (x) => {
    let total = 0;
    let weight = 0;
    for (let o = 0; o < octaves; o++) {
      const f = x * 2 ** o;
      const i = Math.floor(f);
      const t = smooth(f - i);
      const table = tables[o];
      const amp = 0.5 ** o;
      total += lerp(table[i & 63], table[(i + 1) & 63], t) * amp;
      weight += amp;
    }
    return total / weight;
  };
}

// ───────────────────────── canvas ─────────────────────────

class Canvas {
  constructor() {
    this.px = new Float32Array(W * H * 3);
  }

  /** Paint every pixel from fn(x, y) -> [r, g, b]. */
  fill(fn) {
    const { px } = this;
    for (let y = 0, i = 0; y < H; y++) {
      for (let x = 0; x < W; x++, i += 3) {
        const c = fn(x, y);
        px[i] = c[0];
        px[i + 1] = c[1];
        px[i + 2] = c[2];
      }
    }
  }

  /** Vertical gradient through colour stops. */
  sky(stops) {
    const rows = Array.from({ length: H }, (_, y) => ramp(stops, y / (H - 1)));
    this.fill((x, y) => rows[y]);
  }

  /**
   * Composite a shape given as a signed distance in pixels (negative inside).
   * mode: 'over' (default) or 'add'. color may be a function (x, y) -> colour.
   */
  shape(box, distance, color, alpha = 1, mode = 'over', feather = 1) {
    const x0 = Math.max(0, Math.floor(box[0]));
    const y0 = Math.max(0, Math.floor(box[1]));
    const x1 = Math.min(W - 1, Math.ceil(box[2]));
    const y1 = Math.min(H - 1, Math.ceil(box[3]));
    const { px } = this;
    const dynamic = typeof color === 'function';
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = distance(x + 0.5, y + 0.5);
        if (d >= feather) continue;
        const coverage = d <= -feather ? 1 : 0.5 - d / (2 * feather);
        const a = alpha * coverage;
        if (a <= 0.002) continue;
        const c = dynamic ? color(x, y) : color;
        const i = (y * W + x) * 3;
        if (mode === 'add') {
          px[i] += c[0] * a;
          px[i + 1] += c[1] * a;
          px[i + 2] += c[2] * a;
        } else {
          px[i] += (c[0] - px[i]) * a;
          px[i + 1] += (c[1] - px[i + 1]) * a;
          px[i + 2] += (c[2] - px[i + 2]) * a;
        }
      }
    }
  }

  disc(cx, cy, r, color, alpha = 1, mode = 'over', feather = 1) {
    this.shape([cx - r - 2, cy - r - 2, cx + r + 2, cy + r + 2], (x, y) => Math.hypot(x - cx, y - cy) - r, color, alpha, mode, feather);
  }

  ring(cx, cy, r, width, color, alpha = 1, mode = 'over') {
    const outer = r + width;
    this.shape([cx - outer - 2, cy - outer - 2, cx + outer + 2, cy + outer + 2], (x, y) => Math.abs(Math.hypot(x - cx, y - cy) - r) - width / 2, color, alpha, mode);
  }

  /** Soft radial light. */
  glow(cx, cy, r, color, strength = 1) {
    this.shape([cx - r, cy - r, cx + r, cy + r], () => -1e9, (x, y) => {
      const t = clamp01(1 - Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / r);
      const k = t * t * strength;
      return [color[0] * k, color[1] * k, color[2] * k];
    }, 1, 'add');
  }

  line(xa, ya, xb, yb, width, color, alpha = 1, mode = 'over') {
    const dx = xb - xa;
    const dy = yb - ya;
    const len2 = dx * dx + dy * dy || 1;
    const pad = width + 2;
    this.shape([Math.min(xa, xb) - pad, Math.min(ya, yb) - pad, Math.max(xa, xb) + pad, Math.max(ya, yb) + pad], (x, y) => {
      const t = clamp01(((x - xa) * dx + (y - ya) * dy) / len2);
      return Math.hypot(x - xa - dx * t, y - ya - dy * t) - width / 2;
    }, color, alpha, mode);
  }

  rect(x0, y0, x1, y1, radius, color, alpha = 1) {
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const hx = (x1 - x0) / 2 - radius;
    const hy = (y1 - y0) / 2 - radius;
    this.shape([x0 - 2, y0 - 2, x1 + 2, y1 + 2], (x, y) => {
      const qx = Math.abs(x - cx) - hx;
      const qy = Math.abs(y - cy) - hy;
      return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
    }, color, alpha);
  }

  /** Convex polygon (either winding). */
  polygon(input, color, alpha = 1) {
    let area = 0;
    for (let i = 0; i < input.length; i++) {
      const a = input[i];
      const b = input[(i + 1) % input.length];
      area += a[0] * b[1] - b[0] * a[1];
    }
    const points = area < 0 ? [...input].reverse() : input;
    const edges = points.map((p, i) => {
      const q = points[(i + 1) % points.length];
      const ex = q[0] - p[0];
      const ey = q[1] - p[1];
      const len = Math.hypot(ex, ey) || 1;
      return [p[0], p[1], ey / len, -ex / len];
    });
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    this.shape([Math.min(...xs) - 2, Math.min(...ys) - 2, Math.max(...xs) + 2, Math.max(...ys) + 2], (x, y) => {
      let d = -1e9;
      for (const [px, py, nx, ny] of edges) d = Math.max(d, (x - px) * nx + (y - py) * ny);
      return d;
    }, color, alpha);
  }

  /** Tilted ellipse outline; `hide(x, y)` can cut the part that passes behind something. */
  ellipseRing(cx, cy, rx, ry, tilt, width, color, alpha = 1, hide = null) {
    const cos = Math.cos(tilt);
    const sin = Math.sin(tilt);
    const reach = Math.max(rx, ry) + width + 2;
    this.shape([cx - reach, cy - reach, cx + reach, cy + reach], (x, y) => {
      if (hide && hide(x, y)) return 1e9;
      const u = (x - cx) * cos + (y - cy) * sin;
      const v = -(x - cx) * sin + (y - cy) * cos;
      const k = Math.hypot(u / rx, v / ry);
      // First-order distance to the ellipse.
      const grad = Math.hypot(u / (rx * rx), v / (ry * ry)) / (k || 1);
      return Math.abs(k - 1) / (grad || 1) - width / 2;
    }, color, alpha);
  }

  /** Everything below the curve y = top(x) is filled; colour runs from `top` to `bottom`. */
  terrain(top, colorTop, colorBottom, alpha = 1, depth = H) {
    const heights = Float32Array.from({ length: W }, (_, x) => top(x + 0.5));
    let highest = H;
    for (const h of heights) if (h < highest) highest = h;
    this.shape([0, highest - 2, W, H], (x, y) => heights[Math.min(W - 1, Math.floor(x))] - y, (x, y) => mixColor(colorTop, colorBottom, clamp01((y - heights[x]) / depth)), alpha);
  }

  /** Scattered points of light above `maxY`. */
  stars(rand, count, maxY, color) {
    for (let i = 0; i < count; i++) {
      const x = rand() * W;
      const y = rand() * maxY;
      const size = 0.5 + rand() * rand() * 1.9;
      this.disc(x, y, size, color, 0.35 + rand() * 0.65, 'over', 0.8);
      if (size > 1.7) this.glow(x, y, 9, color, 0.35);
    }
  }

  vignette(strength) {
    const { px } = this;
    for (let y = 0, i = 0; y < H; y++) {
      for (let x = 0; x < W; x++, i += 3) {
        const dx = (x - W / 2) / (W / 2);
        const dy = (y - H / 2) / (H / 2);
        const k = 1 - strength * Math.min(1, (dx * dx + dy * dy) * 0.6);
        px[i] *= k;
        px[i + 1] *= k;
        px[i + 2] *= k;
      }
    }
  }

  /** Fade toward `color` at the bottom so the wordmark stays legible on any scene. */
  scrim(color, from, strength) {
    const { px } = this;
    for (let y = Math.max(0, Math.floor(from)); y < H; y++) {
      const a = strength * smooth(clamp01((y - from) / (H - from)));
      for (let x = 0, i = y * W * 3; x < W; x++, i += 3) {
        px[i] += (color[0] - px[i]) * a;
        px[i + 1] += (color[1] - px[i + 1]) * a;
        px[i + 2] += (color[2] - px[i + 2]) * a;
      }
    }
  }

  /** Quantise to 8 bits with a subtle film grain (triangular noise, equal on all channels). */
  toPng(grainSeed, grain = 0.009) {
    const rand = randomSource(`grain:${grainSeed}`);
    const out = new Uint8Array(W * H * 3);
    const { px } = this;
    for (let i = 0; i < px.length; i += 3) {
      const n = (rand() + rand() - 1) * grain;
      out[i] = Math.round(clamp01(px[i] + n) * 255);
      out[i + 1] = Math.round(clamp01(px[i + 1] + n) * 255);
      out[i + 2] = Math.round(clamp01(px[i + 2] + n) * 255);
    }
    return encodePng(W, H, out);
  }
}

// ───────────────────────── dot-matrix wordmark ─────────────────────────

const GLYPHS = {
  A: '01110 10001 10001 11111 10001 10001 10001', B: '11110 10001 10001 11110 10001 10001 11110',
  C: '01110 10001 10000 10000 10000 10001 01110', D: '11110 10001 10001 10001 10001 10001 11110',
  E: '11111 10000 10000 11110 10000 10000 11111', F: '11111 10000 10000 11110 10000 10000 10000',
  G: '01110 10001 10000 10111 10001 10001 01111', H: '10001 10001 10001 11111 10001 10001 10001',
  I: '01110 00100 00100 00100 00100 00100 01110', J: '00111 00010 00010 00010 00010 10010 01100',
  K: '10001 10010 10100 11000 10100 10010 10001', L: '10000 10000 10000 10000 10000 10000 11111',
  M: '10001 11011 10101 10101 10001 10001 10001', N: '10001 11001 10101 10011 10001 10001 10001',
  O: '01110 10001 10001 10001 10001 10001 01110', P: '11110 10001 10001 11110 10000 10000 10000',
  Q: '01110 10001 10001 10001 10101 10010 01101', R: '11110 10001 10001 11110 10100 10010 10001',
  S: '01111 10000 10000 01110 00001 00001 11110', T: '11111 00100 00100 00100 00100 00100 00100',
  U: '10001 10001 10001 10001 10001 10001 01110', V: '10001 10001 10001 10001 10001 01010 00100',
  W: '10001 10001 10001 10101 10101 10101 01010', X: '10001 10001 01010 00100 01010 10001 10001',
  Y: '10001 10001 01010 00100 00100 00100 00100', Z: '11111 00001 00010 00100 01000 10000 11111',
  0: '01110 10001 10011 10101 11001 10001 01110', 1: '00100 01100 00100 00100 00100 00100 01110',
  2: '01110 10001 00001 00010 00100 01000 11111', 3: '11110 00001 00001 01110 00001 00001 11110',
  4: '00010 00110 01010 10010 11111 00010 00010', 5: '11111 10000 11110 00001 00001 10001 01110',
  6: '00110 01000 10000 11110 10001 10001 01110', 7: '11111 00001 00010 00100 01000 01000 01000',
  8: '01110 10001 10001 01110 10001 10001 01110', 9: '01110 10001 10001 01111 00001 00010 01100',
  '&': '01100 10010 10100 01000 10101 10010 01101', "'": '00100 00100 01000 00000 00000 00000 00000',
  ':': '00000 00100 00100 00000 00100 00100 00000', '-': '00000 00000 00000 11111 00000 00000 00000',
  '.': '00000 00000 00000 00000 00000 00110 00110', '!': '00100 00100 00100 00100 00100 00000 00100',
  '+': '00000 00100 00100 11111 00100 00100 00000', ' ': '00000 00000 00000 00000 00000 00000 00000',
};

/** Break a title into at most three lines of at most `limit` characters. */
function wrapTitle(title, limit = 13) {
  const words = title.toUpperCase().normalize('NFD').replace(/[^A-Z0-9&'\-.!+ ]/g, ' ').split(/\s+/).filter(Boolean);
  const lines = [];
  for (const word of words) {
    const last = lines[lines.length - 1];
    if (last !== undefined && `${last} ${word}`.length <= limit) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  while (lines.length > 3) {
    lines[lines.length - 2] = `${lines[lines.length - 2]} ${lines[lines.length - 1]}`;
    lines.pop();
  }
  return lines;
}

function wordmark(canvas, title, ink, shadow) {
  const lines = wrapTitle(title.replace(/:/g, ' '));
  const longest = Math.max(...lines.map((line) => line.length), 1);
  const pitch = Math.max(4, Math.min(7.5, 404 / (longest * 6 - 1)));
  const lineHeight = pitch * 9;
  const left = 40;
  let top = H - 44 - lines.length * lineHeight + pitch * 2;
  for (const line of lines) {
    for (let c = 0; c < line.length; c++) {
      const rows = (GLYPHS[line[c]] || GLYPHS[' ']).split(' ');
      for (let r = 0; r < 7; r++) {
        for (let k = 0; k < 5; k++) {
          if (rows[r][k] !== '1') continue;
          const x = left + (c * 6 + k) * pitch + pitch / 2;
          const y = top + r * pitch + pitch / 2;
          canvas.disc(x + pitch * 0.18, y + pitch * 0.22, pitch * 0.4, shadow, 0.55);
          canvas.disc(x, y, pitch * 0.37, ink, 1, 'over', 0.7);
        }
      }
    }
    top += lineHeight;
  }
  return lines;
}

// ───────────────────────── scenes ─────────────────────────

const scenes = {
  /** Striped sun over a perspective grid. */
  sunGrid(c, p, rand) {
    const horizon = 300;
    c.sky([[p.sky[0], 0], [p.sky[1], 0.3], [p.sky[2], 0.52], [p.sky[3], 0.59], [p.ground, 0.6], [p.ground, 1]]);
    c.stars(rand, 70, horizon - 90, p.star);
    const cx = W / 2;
    const cy = horizon - 22;
    const r = 118;
    c.glow(cx, cy, 250, p.glow, 0.55);
    c.shape([cx - r, cy - r, cx + r, horizon], (x, y) => {
      if (y > horizon) return 1e9;
      // Slits that widen toward the horizon.
      const band = (y - (cy - r * 0.42)) / 15;
      if (band > 0 && band - Math.floor(band) < 0.16 + Math.floor(band) * 0.085) return 1e9;
      return Math.hypot(x - cx, y - cy) - r;
    }, (x, y) => mixColor(p.sunTop, p.sunBottom, clamp01((y - (cy - r)) / (1.75 * r))));
    // Floor: lines converge on the vanishing point, rows bunch up toward the horizon.
    const depth = H - horizon;
    c.shape([0, horizon, W, H], (x, y) => {
      const t = (y - horizon) / depth;
      if (t <= 0.004) return 1e9;
      const u = (x - cx) / t / 62;
      const column = Math.abs(u - Math.round(u)) * 62 * t;
      const v = 1.35 / t;
      const row = (Math.abs(v - Math.round(v)) * t * t * depth) / 1.35;
      return Math.min(column, row) - (0.5 + t * 0.9);
    }, (x, y) => mixColor(p.gridFar, p.grid, clamp01((y - horizon) / depth * 1.3)), 0.95);
    c.shape([0, horizon - 2, W, horizon + 2], (x, y) => Math.abs(y - horizon) - 1, p.grid, 0.9);
    c.glow(cx, horizon, 300, p.grid, 0.16);
  },

  /** Moon over layered swells. */
  tides(c, p, rand) {
    c.sky([[p.sky[0], 0], [p.sky[1], 0.45], [p.sky[2], 0.72], [p.sky[2], 1]]);
    c.stars(rand, 55, 230, p.star);
    const mx = 352;
    const my = 138;
    c.glow(mx, my, 210, p.moon, 0.3);
    c.disc(mx, my, 62, p.moon);
    c.disc(mx - 22, my - 14, 13, p.sky[1], 0.16);
    c.disc(mx + 18, my + 20, 8, p.sky[1], 0.13);
    c.disc(mx + 6, my - 30, 5, p.sky[1], 0.1);
    const bands = p.waves.length;
    for (let i = 0; i < bands; i++) {
      const base = 262 + i * 44;
      const amp = 9 + i * 3.5;
      const phase = rand() * 6.28;
      const len = 150 + i * 38;
      const top = (x) => base + Math.sin(x / len * 6.28 + phase) * amp + Math.sin(x / (len * 0.37) * 6.28 + phase * 2.1) * amp * 0.3;
      c.terrain(top, p.waves[i], p.waves[Math.min(bands - 1, i + 1)], 1, 90);
      c.shape([0, base - amp * 1.5 - 3, W, base + amp * 1.5 + 3], (x, y) => Math.abs(y - top(x)) - 0.9, p.foam, 0.5 - i * 0.07);
      // Moonlight catches each crest below the moon.
      c.shape([mx - 90, base - amp * 1.5 - 3, mx + 90, base + amp * 1.5 + 8], (x, y) => Math.max(Math.abs(y - top(x) - 3) - 2.2, Math.abs(x - mx) - (58 - i * 8)), p.moon, 0.5 - i * 0.07);
    }
  },

  /** A crown of light over ash mountains. */
  crown(c, p, rand) {
    c.sky([[p.sky[0], 0], [p.sky[1], 0.4], [p.sky[2], 0.66], [p.sky[3], 0.8], [p.sky[3], 1]]);
    c.glow(W / 2, 372, 330, p.ember, 0.42);
    for (let i = 0; i < 90; i++) {
      const x = rand() * W;
      const y = 60 + rand() * 330;
      c.disc(x, y, 0.6 + rand() * 1.5, p.ember, 0.25 + rand() * 0.6, 'add', 0.9);
    }
    const cx = W / 2;
    const top = 92;
    const baseY = 212;
    const gold = (x, y) => mixColor(p.goldTop, p.goldBottom, clamp01((y - top) / (baseY - top + 26)));
    c.glow(cx, 160, 190, p.goldTop, 0.3);
    const spikes = [[-112, 34], [-58, 6], [0, -8], [58, 6], [112, 34]];
    for (let i = 0; i < spikes.length; i++) {
      const [dx, dy] = spikes[i];
      const half = 31;
      c.polygon([[cx + dx, top + dy], [cx + dx + half, baseY], [cx + dx - half, baseY]], gold);
      c.disc(cx + dx, top + dy - 4, 9, p.goldTop);
    }
    c.rect(cx - 146, baseY - 8, cx + 146, baseY + 26, 5, gold);
    for (const dx of [-98, -49, 0, 49, 98]) c.disc(cx + dx, baseY + 9, 5.5, p.sky[0], 0.85);
    const layers = p.ridges.length;
    for (let i = 0; i < layers; i++) {
      const n = noise1(rand, 5);
      const base = 318 + i * 52;
      const amp = 120 - i * 22;
      c.terrain((x) => base - (n(x / (170 - i * 28) + i * 7) - 0.45) * amp - Math.abs(Math.sin(x / (37 + i * 9))) * 9, p.ridges[i], p.ridges[Math.min(layers - 1, i + 1)], 1, 150);
    }
  },

  /** Ringed planet, charted orbits and a falling star. */
  planet(c, p, rand) {
    c.sky([[p.sky[0], 0], [p.sky[1], 0.55], [p.sky[2], 1]]);
    c.glow(120, 90, 300, p.nebula, 0.3);
    c.stars(rand, 150, H, p.star);
    for (let i = 0; i < 4; i++) {
      const r = 120 + i * 62;
      c.shape([0, 0, W, H], (x, y) => {
        const angle = Math.atan2(y - 420, x - 372);
        const dash = Math.abs(((angle * r) / 13) % 2) < 1 ? 0 : 1e9;
        return Math.max(Math.abs(Math.hypot(x - 372, y - 420) - r) - 0.7, dash);
      }, p.orbit, 0.5 - i * 0.08);
    }
    const cx = 330;
    const cy = 250;
    const r = 104;
    const tilt = -0.42;
    const far = (x, y) => (y - cy) * Math.cos(tilt) - (x - cx) * Math.sin(tilt) < 0;
    c.glow(cx, cy, 240, p.planet[1], 0.25);
    c.ellipseRing(cx, cy, 196, 48, tilt, 17, p.ring, 0.9);
    c.ellipseRing(cx, cy, 181, 44, tilt, 2.5, p.sky[1], 0.7);
    c.disc(cx, cy, r, (x, y) => {
      const v = (y - cy) * Math.cos(-0.3) + (x - cx) * Math.sin(-0.3);
      const band = 0.5 + 0.5 * Math.sin(v / 15 + Math.sin(v / 37) * 2);
      const base = mixColor(p.planet[0], p.planet[1], smooth(band));
      const light = clamp01(0.55 + ((x - cx) * -0.62 + (y - cy) * -0.6) / (r * 1.25));
      return mixColor(p.planet[2], base, 0.25 + light * 0.75);
    });
    // The near half of the ring passes in front of the planet.
    c.ellipseRing(cx, cy, 196, 48, tilt, 17, p.ring, 0.95, far);
    c.ellipseRing(cx, cy, 181, 44, tilt, 2.5, p.sky[1], 0.7, far);
    c.disc(104, 300, 17, mixColor(p.planet[2], p.ring, 0.6));
    c.disc(98, 294, 17, p.ring, 0.25);
    for (let i = 0; i < 36; i++) {
      const t = i / 35;
      c.disc(112 + t * 150, 150 - t * 96, 2.8 * (1 - t) + 0.4, p.star, 0.9 * (1 - t), 'add');
    }
    c.glow(112, 150, 26, p.star, 0.9);
  },

  /** Nested routes on a circuit board. */
  circuit(c, p, rand) {
    c.sky([[p.sky[0], 0], [p.sky[1], 1]]);
    c.shape([0, 0, W, H], (x, y) => Math.min(Math.abs((x % 32) - 16), Math.abs((y % 32) - 16)) - 0.4, p.trace, 0.35);
    const cx = W / 2;
    const cy = 214;
    c.glow(cx, cy, 300, p.accent[1], 0.2);
    for (let i = 0; i < 6; i++) {
      const size = 34 + i * 30;
      const gapSide = Math.floor(rand() * 4);
      c.shape([cx - size - 6, cy - size - 6, cx + size + 6, cy + size + 6], (x, y) => {
        const dx = x - cx;
        const dy = y - cy;
        const square = Math.abs(Math.max(Math.abs(dx), Math.abs(dy)) - size) - (i % 2 ? 1.6 : 3.2);
        const side = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 0 : 2) : (dy > 0 ? 1 : 3);
        const along = side % 2 === 0 ? dy : dx;
        return side === gapSide && Math.abs(along) < 15 ? 1e9 : square;
      }, p.accent[i % p.accent.length], 0.95 - i * 0.09);
    }
    c.disc(cx, cy, 13, p.accent[0]);
    c.disc(cx, cy, 5.5, p.sky[0]);
    for (let i = 0; i < 9; i++) {
      const x = 16 + 32 * Math.floor(rand() * 16);
      const y = 16 + 32 * Math.floor(rand() * 12);
      const x2 = 16 + 32 * Math.floor(rand() * 16);
      const color = p.accent[i % p.accent.length];
      c.line(x, y, x2, y, 2.2, color, 0.55);
      c.line(x2, y, x2, y + 32 * (rand() < 0.5 ? 1 : -1), 2.2, color, 0.55);
      c.disc(x, y, 5, color, 0.9);
      c.disc(x, y, 2.2, p.sky[0]);
    }
  },

  /** A lantern adrift over dusk hills. */
  lantern(c, p, rand) {
    c.sky([[p.sky[0], 0], [p.sky[1], 0.36], [p.sky[2], 0.62], [p.sky[3], 0.78], [p.sky[3], 1]]);
    c.stars(rand, 60, 210, p.star);
    const lx = 300;
    const ly = 172;
    c.glow(lx, ly, 280, p.glow, 0.55);
    for (let i = 3; i >= 1; i--) c.ring(lx, ly, 46 + i * 31, 1.6, p.light, 0.3 - i * 0.06);
    c.line(lx, ly - 76, lx, ly - 46, 2.5, p.frame);
    c.ring(lx, ly - 83, 7, 2.4, p.frame);
    c.rect(lx - 27, ly - 50, lx + 27, ly - 38, 4, p.frame);
    c.rect(lx - 33, ly - 40, lx + 33, ly + 40, 15, p.light);
    c.glow(lx, ly, 70, p.light, 0.6);
    for (const dx of [-11, 11]) c.line(lx + dx, ly - 38, lx + dx, ly + 38, 2.2, p.frame, 0.75);
    c.rect(lx - 27, ly + 37, lx + 27, ly + 49, 4, p.frame);
    const layers = p.hills.length;
    for (let i = 0; i < layers; i++) {
      const n = noise1(rand, 2);
      const base = 322 + i * 50;
      c.terrain((x) => base - (n(x / 215 + i * 3.3) - 0.5) * (96 - i * 14), p.hills[i], p.hills[Math.min(layers - 1, i + 1)], 1, 130);
    }
    for (let i = 0; i < 26; i++) {
      const x = rand() * W;
      const y = 150 + rand() * 250;
      c.glow(x, y, 9 + rand() * 6, p.light, 0.7);
      c.disc(x, y, 1.3, p.star, 0.95);
    }
  },

  /** Interlocking gears. */
  engine(c, p, rand) {
    c.fill((x, y) => ramp([[p.sky[0], 0], [p.sky[1], 0.55], [p.sky[2], 1]], clamp01((x * 0.45 + y * 0.75) / (W * 1.1))));
    c.glow(150, 380, 380, p.leaf, 0.14);
    const gear = (cx, cy, r, teeth, phase, color, hub) => {
      const tooth = r * 0.17;
      c.shape([cx - r - tooth - 3, cy - r - tooth - 3, cx + r + tooth + 3, cy + r + tooth + 3], (x, y) => {
        const d = Math.hypot(x - cx, y - cy);
        const angle = Math.atan2(y - cy, x - cx) + phase;
        const wave = Math.cos(angle * teeth);
        const outer = r + tooth * clamp01(wave * 2.2 + 0.5);
        return Math.max(d - outer, r * 0.6 - d);
      }, color);
      for (let i = 0; i < 5; i++) {
        const a = phase + (i * Math.PI * 2) / 5;
        c.line(cx, cy, cx + Math.cos(a) * r * 0.62, cy + Math.sin(a) * r * 0.62, r * 0.11, color);
      }
      c.disc(cx, cy, r * 0.25, color);
      c.disc(cx, cy, r * 0.1, hub);
    };
    gear(196, 196, 132, 18, 0.1, p.metal[0], p.sky[0]);
    gear(398, 108, 82, 12, 0.39, p.metal[1], p.sky[0]);
    gear(424, 262, 50, 8, 0.2, p.metal[2], p.sky[0]);
    // A sprig growing through the machine.
    const stem = (t) => [300 + t * 190 - Math.sin(t * 3.1) * 26, 352 - t * 250 + Math.sin(t * 5) * 14];
    for (let i = 0; i < 40; i++) c.line(...stem(i / 40), ...stem((i + 1) / 40), 3, p.leaf, 0.95);
    for (let i = 1; i <= 8; i++) {
      const [x, y] = stem(i / 9);
      const [nx2, ny2] = stem(i / 9 + 0.02);
      const a = Math.atan2(ny2 - y, nx2 - x) + (i % 2 ? 0.95 : -0.95);
      const len = 44 - i * 2.4 + rand() * 6;
      const tip = [x + Math.cos(a) * len, y + Math.sin(a) * len];
      const nx = -Math.sin(a) * len * 0.27;
      const ny = Math.cos(a) * len * 0.27;
      const mid = [x + Math.cos(a) * len * 0.45, y + Math.sin(a) * len * 0.45];
      c.polygon([[x, y], [mid[0] + nx, mid[1] + ny], tip, [mid[0] - nx, mid[1] - ny]], i % 2 ? p.leaf : p.leafDark);
      c.line(x, y, tip[0], tip[1], 1.1, p.sky[0], 0.45);
    }
  },

  /** Flat-topped mesas under a huge sun. */
  mesa(c, p, rand) {
    c.sky([[p.sky[0], 0], [p.sky[1], 0.26], [p.sky[2], 0.5], [p.sky[3], 0.68], [p.sky[4], 0.76], [p.sky[4], 1]]);
    c.glow(W / 2, 250, 330, p.sun, 0.4);
    c.disc(W / 2, 232, 112, p.sun);
    c.shape([0, 212, W, 250], (x, y) => Math.max(Math.hypot(x - W / 2, y - 232) - 112, Math.min(Math.abs(y - 222) - 1.2, Math.abs(y - 238) - 2)), p.sky[3], 0.5);
    const layers = p.rock.length;
    for (let i = 0; i < layers; i++) {
      const n = noise1(rand, 3);
      const base = 300 + i * 50;
      const steps = 4 - i;
      c.terrain((x) => {
        const raw = n(x / (120 + i * 30) + i * 5.1);
        const stepped = Math.round(raw * steps * 1.6) / (steps * 1.6);
        return base - (lerp(raw, stepped, 0.86) - 0.4) * (150 - i * 26);
      }, p.rock[i], p.rock[Math.min(layers - 1, i + 1)], 1, 120);
    }
    for (let i = 0; i < 3; i++) {
      const x = 70 + i * 170 + rand() * 50;
      const y = 452 + rand() * 24;
      const hgt = 34 + rand() * 20;
      c.rect(x - 3, y - hgt, x + 3, y, 3, p.rock[layers - 1]);
      c.rect(x - 13, y - hgt * 0.72, x - 8, y - hgt * 0.36, 2.5, p.rock[layers - 1]);
      c.rect(x - 12, y - hgt * 0.42, x, y - hgt * 0.32, 2.5, p.rock[layers - 1]);
      c.rect(x + 8, y - hgt * 0.9, x + 13, y - hgt * 0.5, 2.5, p.rock[layers - 1]);
      c.rect(x, y - hgt * 0.58, x + 12, y - hgt * 0.48, 2.5, p.rock[layers - 1]);
    }
  },

  /** Cut-paper hills and a castle. */
  paper(c, p, rand) {
    c.sky([[p.sky[0], 0], [p.sky[1], 1]]);
    c.disc(392, 112, 54, p.sun);
    c.disc(392, 112, 70, p.sun, 0.22);
    const castle = (x, y, s, color) => {
      const tower = (tx, w, h) => {
        c.rect(tx - w / 2, y - h, tx + w / 2, y + 4, 1.5, color);
        for (let k = -1; k <= 1; k++) c.rect(tx + k * w * 0.36 - w * 0.13, y - h - s * 9, tx + k * w * 0.36 + w * 0.13, y - h + 2, 1, color);
      };
      tower(x - s * 46, s * 30, s * 92);
      tower(x + s * 46, s * 30, s * 92);
      tower(x, s * 40, s * 128);
      c.rect(x - s * 46, y - s * 56, x + s * 46, y + 4, 1.5, color);
      c.polygon([[x, y - s * 172], [x + s * 17, y - s * 134], [x - s * 17, y - s * 134]], p.flag);
      c.rect(x - s * 9, y - s * 30, x + s * 9, y + 4, s * 9, p.sky[0], 0.9);
    };
    const layers = p.layers.length;
    for (let i = 0; i < layers; i++) {
      const n = noise1(rand, 2);
      const base = 262 + i * 44;
      const top = (x) => base - (n(x / 190 + i * 9.7) - 0.5) * (120 - i * 18);
      if (i === 1) castle(176, top(176) - 34, 1.0, p.castle);
      // A soft drop shadow lifts each sheet off the one behind it.
      c.terrain((x) => top(x) - 7, p.shade, p.shade, 0.16, 1);
      c.terrain(top, p.layers[i], mixColor(p.layers[i], p.shade, 0.16), 1, 220);
    }
  },

  /** Neon arcs over a pixel skyline. */
  arcade(c, p, rand) {
    c.sky([[p.sky[0], 0], [p.sky[1], 0.7], [p.sky[2], 1]]);
    for (let i = 0; i < 80; i++) {
      const x = Math.floor(rand() * 64) * 8;
      const y = Math.floor(rand() * 34) * 8;
      c.rect(x + 2, y + 2, x + 6, y + 6, 0, p.arcs[i % p.arcs.length], 0.25 + rand() * 0.6);
    }
    const cx = W / 2;
    const cy = 266;
    c.glow(cx, cy, 330, p.arcs[0], 0.2);
    p.arcs.forEach((color, i) => {
      const r = 212 - i * 30;
      c.shape([cx - r - 20, cy - r - 20, cx + r + 20, cy + 2], (x, y) => (y > cy ? 1e9 : Math.abs(Math.hypot(x - cx, y - cy) - r) - 11), color);
      c.shape([cx - r - 40, cy - r - 40, cx + r + 40, cy + 2], (x, y) => (y > cy ? 1e9 : Math.abs(Math.hypot(x - cx, y - cy) - r) - 20), color, 0.12, 'add');
    });
    for (let x = 0; x < W; x += 32) {
      const hgt = 2 + Math.floor(rand() * 6);
      for (let k = 0; k < hgt; k++) {
        const y = 322 - k * 14;
        c.rect(x + 1, y - 13, x + 31, y - 1, 0, k === hgt - 1 ? p.cityTop : p.city, 1);
        if (rand() < 0.5) c.rect(x + 8, y - 10, x + 14, y - 5, 0, p.arcs[2], 0.9);
        if (rand() < 0.4) c.rect(x + 19, y - 10, x + 25, y - 5, 0, p.arcs[3], 0.9);
      }
    }
    c.rect(0, 321, W, H, 0, p.sky[2]);
  },

  /** Koi circling under ripples. */
  koi(c, p, rand) {
    c.fill((x, y) => ramp([[p.water[0], 0], [p.water[1], 0.5], [p.water[2], 1]], clamp01(Math.hypot(x - 300, y - 170) / 420)));
    const ripples = [[150, 150, 5], [372, 300, 6], [420, 96, 3]];
    for (const [rx, ry, count] of ripples) {
      for (let i = 1; i <= count; i++) c.ring(rx, ry, i * 23, 1.5, p.ripple, 0.42 - i * 0.05);
    }
    const fish = (cx, cy, angle, s, body, patch) => {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const at = (u, v) => [cx + (u * cos - v * sin) * s, cy + (u * sin + v * cos) * s];
      c.shape([cx - 110 * s, cy - 110 * s, cx + 110 * s, cy + 110 * s], (x, y) => {
        const u = ((x - cx) * cos + (y - cy) * sin) / s;
        const v = (-(x - cx) * sin + (y - cy) * cos) / s;
        const width = u > 0 ? 21 * Math.sqrt(Math.max(0, 1 - (u / 52) ** 2)) : 21 * Math.max(0, 1 + u / 74);
        return u < -74 || u > 52 ? 1e9 : (Math.abs(v + Math.sin(u / 22) * 5) - width) * s;
      }, body);
      const tail = [at(-66, 0), at(-106, -24), at(-94, 0), at(-106, 24)];
      c.polygon([tail[0], tail[1], tail[2]], body, 0.92);
      c.polygon([tail[0], tail[2], tail[3]], body, 0.92);
      c.polygon([at(8, -19), at(-6, -44), at(-22, -17)], body, 0.75);
      c.polygon([at(8, 19), at(-22, 17), at(-6, 44)], body, 0.75);
      c.disc(...at(18, -3), 12 * s, patch, 0.95);
      c.disc(...at(-22, 4), 9 * s, patch, 0.95);
      c.disc(...at(38, -8), 2.4 * s, p.eye);
      c.disc(...at(38, 8), 2.4 * s, p.eye);
    };
    fish(228, 232, -0.55, 1.12, p.fish[0], p.fish[2]);
    fish(330, 168, 2.45, 0.9, p.fish[2], p.fish[1]);
    for (let i = 0; i < 5; i++) {
      const x = 40 + rand() * 430;
      const y = 40 + rand() * 300;
      const r = 20 + rand() * 18;
      const cut = rand() * 6.28;
      c.shape([x - r - 2, y - r - 2, x + r + 2, y + r + 2], (px, py) => {
        const a = Math.atan2(py - y, px - x) - cut;
        const wedge = Math.abs(((a + 9.42) % 6.28) - 3.14) < 0.28 ? 1e9 : -1e9;
        return Math.max(Math.hypot(px - x, py - y) - r, wedge);
      }, mixColor(p.pad, p.water[2], rand() * 0.3), 0.92);
    }
    for (const [rx, ry] of ripples) c.ring(rx, ry, 9, 1.8, p.ripple, 0.6);
  },

  /** Books on shelves. */
  shelf(c, p, rand) {
    c.sky([[p.sky[0], 0], [p.sky[1], 1]]);
    c.glow(380, 70, 380, p.books[0], 0.1);
    for (let row = 0; row < 3; row++) {
      const y = 104 + row * 92;
      let x = 44;
      let n = 0;
      while (x < 440) {
        const w = 15 + Math.floor(rand() * 5) * 5;
        const hgt = 44 + Math.floor(rand() * 5) * 7;
        if (x + w > 468) break;
        const color = p.books[Math.floor(rand() * p.books.length)];
        if (rand() < 0.13 && n > 0) {
          x += 20; // a gap where a book was taken out
          n = 0;
          continue;
        }
        c.rect(x, y - hgt, x + w, y, 2.2, color);
        c.rect(x + 3, y - hgt + 9, x + w - 3, y - hgt + 12, 0, p.sky[0], 0.3);
        c.rect(x + 3, y - 16, x + w - 3, y - 13, 0, p.sky[0], 0.3);
        x += w + 2;
        n++;
      }
      c.rect(30, y, 482, y + 9, 2, p.plank);
      c.rect(30, y + 9, 482, y + 15, 0, p.sky[0], 0.35);
    }
  },
};

// ───────────────────────── palettes ─────────────────────────

const H2 = (list) => list.map(hex);

export const ART = {
  sunGrid: { scene: 'sunGrid', palette: { sky: H2(['#12002b', '#3a0ca3', '#f72585', '#ff9e00']), ground: hex('#0a0018'), star: hex('#ffe3fb'), glow: hex('#ff3d81'), sunTop: hex('#ffe566'), sunBottom: hex('#ff006e'), grid: hex('#00f5d4'), gridFar: hex('#7209b7'), ink: hex('#ffffff'), shadow: hex('#12002b') } },
  tides: { scene: 'tides', palette: { sky: H2(['#020420', '#03045e', '#0a4d8c']), star: hex('#caf0f8'), moon: hex('#e9fbff'), waves: H2(['#1b86b3', '#0f6a9c', '#0a4f82', '#063764', '#031f44', '#010d26']), foam: hex('#caf0f8'), ink: hex('#e9fbff'), shadow: hex('#010d26') } },
  crown: { scene: 'crown', palette: { sky: H2(['#0b090a', '#1d1f24', '#5c1410', '#d9480f']), ember: hex('#ff7b2e'), goldTop: hex('#ffd65a'), goldBottom: hex('#c9770a'), ridges: H2(['#55484a', '#3a3033', '#231d20', '#0f0c0e']), ink: hex('#f5ebe0'), shadow: hex('#0b090a') } },
  planet: { scene: 'planet', palette: { sky: H2(['#0b0221', '#1b0b45', '#35116b']), nebula: hex('#7b2cbf'), star: hex('#ffffff'), orbit: hex('#9d6bde'), planet: H2(['#ff9e00', '#ff5d2e', '#3a0f4f']), ring: hex('#f0c9ff'), ink: hex('#ffd60a'), shadow: hex('#0b0221') } },
  circuit: { scene: 'circuit', palette: { sky: H2(['#021209', '#052a1c']), trace: hex('#0f6b45'), accent: H2(['#d9ed92', '#52b788', '#95d5b2']), ink: hex('#e9f7c1'), shadow: hex('#021209') } },
  lantern: { scene: 'lantern', palette: { sky: H2(['#1c0b3a', '#5a2a9c', '#e0718a', '#ffc58f']), star: hex('#fff6d6'), glow: hex('#ff9f1c'), light: hex('#ffe680'), frame: hex('#2a1245'), hills: H2(['#7a3fa6', '#56297f', '#3a1a5c', '#200d38']), ink: hex('#fff3b0'), shadow: hex('#200d38') } },
  engine: { scene: 'engine', palette: { sky: H2(['#06170f', '#12402c', '#2d6a4f']), leaf: hex('#95d5b2'), leafDark: hex('#52b788'), scrim: 0.95, metal: H2(['#b5835a', '#dcb38a', '#8a5a36']), ink: hex('#e3f5e7'), shadow: hex('#06170f') } },
  mesa: { scene: 'mesa', palette: { sky: H2(['#4a0412', '#a4161a', '#e85d04', '#faa307', '#ffd27a']), sun: hex('#fff3cf'), rock: H2(['#b3301a', '#7d1d18', '#4c1016', '#22090c']), ink: hex('#ffe8b6'), shadow: hex('#22090c') } },
  paper: { scene: 'paper', palette: { sky: H2(['#fdf3e7', '#f9d8c7']), sun: hex('#f6bd60'), flag: hex('#f28482'), castle: hex('#3d405b'), shade: hex('#3d405b'), shadow: hex('#fdf3e7'), scrim: 0.8, layers: H2(['#f5b8a8', '#84a59d', '#f6bd60', '#f28482', '#f5cac3']), ink: hex('#3d405b') } },
  arcade: { scene: 'arcade', palette: { sky: H2(['#080116', '#160a35', '#05010f']), arcs: H2(['#ff006e', '#fb5607', '#ffbe0b', '#3a86ff', '#8338ec']), city: hex('#241063'), cityTop: hex('#3f1d9e'), ink: hex('#ffbe0b'), shadow: hex('#05010f') } },
  koi: { scene: 'koi', palette: { water: H2(['#3fb5a3', '#22877d', '#11514f']), ripple: hex('#e9f5db'), fish: H2(['#f48c42', '#e4572e', '#fefae0']), eye: hex('#11302f'), pad: hex('#74c69d'), ink: hex('#fefae0'), shadow: hex('#0c3a39') } },
  shelf: { scene: 'shelf', palette: { sky: H2(['#1b2a4a', '#0b132b']), books: H2(['#fca311', '#e63946', '#2a9d8f', '#8ecae6', '#ced4da', '#f4a261']), plank: hex('#e5e5e5'), ink: hex('#f1f3f5'), shadow: hex('#0b132b') } },
};

const cache = new Map();

/**
 * Render cover art.
 * @param {object} spec
 * @param {string} spec.title   text of the dot-matrix wordmark
 * @param {string} spec.art     key of ART (scene + palette); defaults to one picked from the seed
 * @param {string} [spec.seed]  varies star fields, ridges, etc. (defaults to the title)
 * @param {number} [spec.addOn] 1, 2, ... marks add-on content: recoloured scene plus a corner ribbon
 * @param {boolean} [spec.cache=true] reuse the image rendered earlier in this process for the same spec
 * @returns {Buffer} PNG, 512x512, 8-bit RGB
 */
export function renderCover({ title, art, seed = title, addOn = 0, cache: useCache = true }) {
  const keys = Object.keys(ART);
  const key = ART[art] ? art : keys[hashString(String(seed)) % keys.length];
  const id = JSON.stringify([title, key, seed, addOn]);
  if (useCache && cache.has(id)) return cache.get(id);

  const { scene, palette } = ART[key];
  const canvas = new Canvas();
  scenes[scene](canvas, palette, randomSource(`${seed}:${addOn}`));

  if (addOn > 0) {
    // Add-ons share the game's world but read as their own item: a hue-rotated
    // scene and a ribbon across the corner.
    const { px } = canvas;
    const turn = 1 + (addOn % 2);
    const amount = 0.6 + 0.18 * ((addOn >> 1) % 2);
    for (let i = 0; i < px.length; i += 3) {
      const r = px[i];
      const g = px[i + 1];
      const b = px[i + 2];
      px[i] = lerp(r, turn === 1 ? g : b, amount);
      px[i + 1] = lerp(g, turn === 1 ? b : r, amount);
      px[i + 2] = lerp(b, turn === 1 ? r : g, amount);
    }
    canvas.polygon([[W - 150, 0], [W, 0], [W, 150]], palette.ink, 0.94);
    const plus = [W - 46, 46];
    canvas.rect(plus[0] - 19, plus[1] - 5, plus[0] + 19, plus[1] + 5, 2, palette.shadow);
    canvas.rect(plus[0] - 5, plus[1] - 19, plus[0] + 5, plus[1] + 19, 2, palette.shadow);
  }

  canvas.vignette(0.34);
  const lines = wrapTitle(title.replace(/:/g, ' ')).length;
  canvas.scrim(palette.shadow, H - 150 - lines * 64, palette.scrim ?? 0.86);
  wordmark(canvas, title, palette.ink, palette.shadow);
  const png = canvas.toPng(`${seed}:${addOn}`);
  cache.set(id, png);
  return png;
}
