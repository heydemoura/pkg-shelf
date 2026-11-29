// Cover art for the demo library. The demo titles are fictional, so their square
// 512x512 icons are drawn here as SVG and rasterised with a headless Chromium
// (playwright-core, a dev dependency). Output: <out>/<TITLE_ID or content id>.png,
// the layout tools/make-fixtures.mjs accepts through its `icons` option.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeContentId } from './make-fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FONT = path.join(ROOT, 'node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2');

const grain = '<filter id="grain" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7"/><feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 0.09 0"/></filter>';
const glow = (id, blur) => `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${blur}"/></filter>`;

// Deterministic pseudo-random numbers so every run paints the same covers.
function rng(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state / 4294967296;
  };
}

function title(lines, { y = 430, size = 54, fill = '#fff', anchor = 'start', x = 36, weight = 900, spacing = -1.5, skew = 0, sub = '', subFill = 'rgba(255,255,255,.75)', shadow = 'rgba(0,0,0,.55)' } = {}) {
  const top = y - (lines.length - 1) * size * 0.98;
  const text = lines.map((line, index) => `<text x="${x}" y="${top + index * size * 0.98}" font-size="${size}" font-weight="${weight}" letter-spacing="${spacing}" text-anchor="${anchor}" fill="${fill}">${line.replace(/&/g, '&amp;')}</text>`).join('');
  const subtitle = sub ? `<text x="${x}" y="${y + 32}" font-size="19" font-weight="800" letter-spacing="5" text-anchor="${anchor}" fill="${subFill}">${sub.replace(/&/g, '&amp;')}</text>` : '';
  return `<g transform="skewX(${skew})" style="paint-order:stroke" stroke="${shadow}" stroke-width="10" stroke-linejoin="round">${text}</g><g transform="skewX(${skew})">${text}${subtitle}</g>`;
}

const MOTIFS = {
  // Synthwave sun over a perspective grid.
  neon({ hue = 0 }) {
    const lines = Array.from({ length: 12 }, (_, i) => `<line x1="${256 + (i - 5.5) * 30}" y1="300" x2="${256 + (i - 5.5) * 190}" y2="512" stroke="#ff4fd8" stroke-width="2" opacity=".8"/>`).join('');
    const rows = Array.from({ length: 8 }, (_, i) => `<line x1="0" x2="512" y1="${300 + (i + 1) ** 2 * 3.4}" y2="${300 + (i + 1) ** 2 * 3.4}" stroke="#ff4fd8" stroke-width="2" opacity=".7"/>`).join('');
    const bands = Array.from({ length: 6 }, (_, i) => `<rect x="120" y="${212 + i * 17}" width="272" height="${3 + i * 1.6}" fill="#1a0b3d"/>`).join('');
    return `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#12052e"/><stop offset=".62" stop-color="#5b1a8a"/><stop offset="1" stop-color="#ff5e8a"/></linearGradient>
      <linearGradient id="sun" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe45e"/><stop offset="1" stop-color="#ff3d81"/></linearGradient>${glow('g', 18)}</defs>
      <g style="filter:hue-rotate(${hue}deg)"><rect width="512" height="300" fill="url(#sky)"/><circle cx="256" cy="210" r="130" fill="#ff3d81" filter="url(#g)" opacity=".7"/>
      <circle cx="256" cy="210" r="112" fill="url(#sun)"/>${bands}<rect y="300" width="512" height="212" fill="#0d0221"/>${lines}${rows}
      <path d="M150 300 l40 -34 l92 0 l46 34z" fill="#0d0221"/><rect x="188" y="286" width="136" height="9" fill="#00e5ff"/></g>`;
  },
  // Moon over layered waves.
  tides() {
    const wave = (y, color, amp, phase) => `<path d="M0 ${y} ${Array.from({ length: 9 }, (_, i) => `Q ${i * 64 + 32} ${y + (i % 2 ? amp : -amp) + phase} ${(i + 1) * 64} ${y}`).join(' ')} L512 512 L0 512Z" fill="${color}"/>`;
    return `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#03131f"/><stop offset="1" stop-color="#0e5a6e"/></linearGradient>${glow('g', 26)}</defs>
      <rect width="512" height="512" fill="url(#sky)"/><circle cx="350" cy="150" r="92" fill="#bff7ff" filter="url(#g)" opacity=".55"/><circle cx="350" cy="150" r="74" fill="#eafcff"/><circle cx="322" cy="132" r="64" fill="#07212f"/>
      ${wave(300, '#0f6f82', 16, 0)}${wave(338, '#0b5566', 20, 4)}${wave(380, '#083f4f', 18, -3)}${wave(424, '#052c3a', 22, 2)}`;
  },
  // Crown silhouette in embers.
  crown({ hue = 0 }) {
    const random = rng(99 + hue);
    const embers = Array.from({ length: 70 }, () => `<circle cx="${random() * 512}" cy="${random() * 420}" r="${0.8 + random() * 2.6}" fill="#ffb347" opacity="${0.25 + random() * 0.7}"/>`).join('');
    return `<defs><radialGradient id="fire" cx=".5" cy=".62" r=".7"><stop offset="0" stop-color="#ff7a18"/><stop offset=".45" stop-color="#7a1c0e"/><stop offset="1" stop-color="#0c0606"/></radialGradient>${glow('g', 14)}</defs>
      <g style="filter:hue-rotate(${hue}deg)"><rect width="512" height="512" fill="url(#fire)"/>${embers}
      <path d="M136 300 L116 150 L196 232 L256 110 L316 232 L396 150 L376 300Z" fill="#ffd27a" filter="url(#g)" opacity=".6"/>
      <path d="M136 300 L116 150 L196 232 L256 110 L316 232 L396 150 L376 300Z" fill="#120808" stroke="#ffcf70" stroke-width="5" stroke-linejoin="round"/>
      <rect x="130" y="304" width="252" height="26" fill="#120808" stroke="#ffcf70" stroke-width="5"/><circle cx="256" cy="110" r="10" fill="#ffcf70"/><circle cx="116" cy="150" r="8" fill="#ffcf70"/><circle cx="396" cy="150" r="8" fill="#ffcf70"/></g>`;
  },
  // Star chart with a constellation.
  stars() {
    const random = rng(4242);
    const stars = Array.from({ length: 150 }, () => `<circle cx="${random() * 512}" cy="${random() * 512}" r="${0.5 + random() * 1.7}" fill="#fff" opacity="${0.3 + random() * 0.7}"/>`).join('');
    const points = [[92, 120], [170, 86], [236, 150], [318, 118], [372, 196], [300, 262], [214, 236]];
    return `<defs><radialGradient id="space" cx=".3" cy=".25" r="1"><stop offset="0" stop-color="#27408b"/><stop offset=".6" stop-color="#0b1440"/><stop offset="1" stop-color="#040714"/></radialGradient>${glow('g', 5)}</defs>
      <rect width="512" height="512" fill="url(#space)"/>${stars}
      <g fill="none" stroke="#9fd0ff" stroke-width="1.2" opacity=".5"><circle cx="256" cy="256" r="232"/><circle cx="256" cy="256" r="168"/><line x1="24" y1="256" x2="488" y2="256"/><line x1="256" y1="24" x2="256" y2="488"/></g>
      <polyline points="${points.map((p) => p.join(',')).join(' ')}" fill="none" stroke="#ffe9a8" stroke-width="2.5"/>
      ${points.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="9" fill="#ffe9a8" filter="url(#g)"/><circle cx="${x}" cy="${y}" r="5" fill="#fff"/>`).join('')}
      <path d="M404 60 l10 26 l26 10 l-26 10 l-10 26 l-10 -26 l-26 -10 l26 -10z" fill="#fff"/>`;
  },
  // Isometric city blocks and traffic streaks.
  grid() {
    const random = rng(77);
    const block = (x, y, w, h, color) => `<g transform="translate(${x} ${y})"><path d="M0 0 l${w} ${-w / 2} l${w} ${w / 2} l${-w} ${w / 2}z" fill="${color}"/><path d="M0 0 l${w} ${w / 2} l0 ${h} l${-w} ${-w / 2}z" fill="#10202b"/><path d="M${w} ${w / 2} l${w} ${-w / 2} l0 ${h} l${-w} ${w / 2}z" fill="#0a151d"/></g>`;
    const blocks = [];
    for (let row = 0; row < 5; row++) for (let col = 0; col < 5; col++) {
      const x = 256 + (col - row) * 62 - 31;
      const y = 150 + (col + row) * 31;
      const h = 30 + random() * 90;
      blocks.push([y, block(x, y - h, 28, h, ['#27e0a3', '#1fb6ff', '#f9f871', '#13c2c2'][Math.floor(random() * 4)])]);
    }
    blocks.sort((a, b) => a[0] - b[0]);
    return `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#06131b"/><stop offset="1" stop-color="#0f3443"/></linearGradient></defs>
      <rect width="512" height="512" fill="url(#bg)"/>
      <g stroke="#ff5252" stroke-width="5" stroke-linecap="round" opacity=".9"><line x1="20" y1="268" x2="210" y2="363"/><line x1="300" y1="72" x2="492" y2="168"/></g>
      <g stroke="#ffe66d" stroke-width="5" stroke-linecap="round" opacity=".9"><line x1="492" y1="268" x2="330" y2="349"/><line x1="212" y1="72" x2="20" y2="168"/></g>
      ${blocks.map((entry) => entry[1]).join('')}`;
  },
  // A lantern glowing between dark trees.
  lantern() {
    const tree = (x, w, h, color) => `<path d="M${x} 512 L${x + w / 2} ${512 - h} L${x + w} 512Z" fill="${color}"/>`;
    return `<defs><radialGradient id="warm" cx=".5" cy=".46" r=".6"><stop offset="0" stop-color="#ffd98a"/><stop offset=".3" stop-color="#c7691d"/><stop offset="1" stop-color="#150c1d"/></radialGradient>${glow('g', 22)}</defs>
      <rect width="512" height="512" fill="url(#warm)"/>
      ${tree(-40, 190, 430, '#1d1226')}${tree(360, 200, 460, '#1d1226')}${tree(60, 150, 320, '#120a18')}${tree(310, 150, 340, '#120a18')}
      <circle cx="256" cy="236" r="70" fill="#fff0b8" filter="url(#g)"/>
      <rect x="230" y="186" width="52" height="84" rx="8" fill="#fff6d6" stroke="#3a1e0c" stroke-width="7"/><path d="M226 186 h60 l-10 -20 h-40z" fill="#3a1e0c"/><rect x="224" y="270" width="64" height="12" fill="#3a1e0c"/>
      <path d="M256 166 v-22" stroke="#3a1e0c" stroke-width="6" stroke-linecap="round"/><circle cx="256" cy="230" r="12" fill="#ff9d1e"/>`;
  },
  // Overgrown machinery.
  engine() {
    const teeth = Array.from({ length: 12 }, (_, i) => `<rect x="-18" y="-150" width="36" height="44" rx="4" transform="rotate(${i * 30})"/>`).join('');
    return `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0b3d2e"/><stop offset="1" stop-color="#9be15d"/></linearGradient></defs>
      <rect width="512" height="512" fill="url(#bg)"/>
      <g transform="translate(256 226)" fill="#072b20"><circle r="116"/>${teeth}<circle r="52" fill="#9be15d"/></g>
      <g fill="none" stroke="#e8ffd0" stroke-width="9" stroke-linecap="round"><path d="M256 232 C 210 180 240 110 300 96"/><path d="M256 232 C 320 220 356 262 350 318"/></g>
      <path d="M300 96 c40 -22 76 0 84 30 c-40 14 -70 4 -84 -30z" fill="#e8ffd0"/><path d="M350 318 c30 28 26 66 2 86 c-26 -24 -28 -58 -2 -86z" fill="#e8ffd0"/>`;
  },
  // Mesas under a huge desert sun.
  outlaws({ hue = 0 }) {
    return `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3b0d0c"/><stop offset=".55" stop-color="#d9541e"/><stop offset="1" stop-color="#f6c667"/></linearGradient></defs>
      <g style="filter:hue-rotate(${hue}deg)"><rect width="512" height="512" fill="url(#sky)"/><circle cx="256" cy="262" r="150" fill="#ffe7a3"/>
      <path d="M0 330 h70 v-80 h90 v60 h60 v40 h292 v162 h-512z" fill="#7a2a12"/><path d="M512 344 h-96 v-108 h-70 v72 h-50 v36z" fill="#5a1d0d"/>
      <rect y="372" width="512" height="140" fill="#2a0c08"/>
      <path d="M232 372 v-70 h-22 v-28 h14 v14 h8 v-46 h16 v72 h8 v-26 h14 v40 h-22 v44z" fill="#1a0705"/></g>`;
  },
  // Stacked paper hills with a castle.
  paper() {
    const hill = (y, color, d) => `<path d="${d}" transform="translate(0 ${y})" fill="${color}" style="filter:drop-shadow(0 -6px 6px rgba(0,0,0,.18))"/>`;
    return `<rect width="512" height="512" fill="#fde2c8"/><circle cx="392" cy="112" r="56" fill="#ff8a5c"/>
      <g fill="#fff"><rect x="208" y="150" width="96" height="120"/><rect x="190" y="126" width="34" height="150"/><rect x="288" y="126" width="34" height="150"/><path d="M186 126 l21 -40 l21 40z M284 126 l21 -40 l21 40z" fill="#ef5d60"/><rect x="242" y="214" width="28" height="56" fill="#fde2c8"/></g>
      ${hill(240, '#f9b384', 'M0 60 Q128 -20 256 40 T512 20 V300 H0Z')}${hill(300, '#ee8572', 'M0 40 Q150 -30 300 30 T512 50 V300 H0Z')}${hill(360, '#ca5f73', 'M0 30 Q110 70 230 20 T512 30 V300 H0Z')}${hill(420, '#63458a', 'M0 40 Q180 -10 330 34 T512 10 V300 H0Z')}`;
  },
  // Neon arcade shapes on black.
  arcade({ hue = 0, controls = true }) {
    const dots = Array.from({ length: 7 }, (_, i) => `<circle cx="${250 + i * 38}" cy="170" r="8" fill="#ffe66d"/>`).join('');
    return `<defs>${glow('g', 7)}</defs><g style="filter:hue-rotate(${hue}deg)"><rect width="512" height="512" fill="#07070d"/>
      <g fill="none" stroke-width="7" stroke-linejoin="round"><g filter="url(#g)" opacity=".9"><rect x="46" y="60" width="420" height="250" rx="18" stroke="#ff2e88"/><path d="M150 170 l-58 -34 a68 68 0 1 1 0 68z" stroke="#ffe66d"/>${controls ? '<path d="M120 392 h80 M160 352 v80" stroke="#00e5ff"/><circle cx="352" cy="372" r="24" stroke="#7cff6b"/><circle cx="412" cy="412" r="24" stroke="#ff2e88"/>' : ''}</g>
      <rect x="46" y="60" width="420" height="250" rx="18" stroke="#ffd0e6"/><path d="M150 170 l-58 -34 a68 68 0 1 1 0 68z" stroke="#fff7c2" fill="#ffe66d"/>${controls ? '<path d="M120 392 h80 M160 352 v80" stroke="#d6fbff"/><circle cx="352" cy="372" r="24" stroke="#e2ffd9"/><circle cx="412" cy="412" r="24" stroke="#ffd0e6"/>' : ''}</g>${dots}</g>`;
  },
  // Two koi circling in a pond.
  koi() {
    const rings = [60, 104, 150, 198, 250].map((r) => `<circle cx="256" cy="232" r="${r}" fill="none" stroke="#e7fffb" stroke-width="2.5" opacity="${0.75 - r / 420}"/>`).join('');
    const fish = (rotation, body, patch) => `<g transform="rotate(${rotation} 256 232) translate(256 120)"><path d="M0 -44 C 30 -30 30 30 0 56 C -30 30 -30 -30 0 -44z" fill="${body}"/><path d="M0 56 l-22 34 q22 -10 44 0z" fill="${body}"/><ellipse cx="6" cy="-8" rx="15" ry="20" fill="${patch}"/><circle cx="-9" cy="-28" r="3.4" fill="#10201e"/></g>`;
    return `<defs><radialGradient id="pond" cx=".5" cy=".45" r=".75"><stop offset="0" stop-color="#3dbfae"/><stop offset="1" stop-color="#0a3b45"/></radialGradient></defs>
      <rect width="512" height="512" fill="url(#pond)"/>${rings}${fish(20, '#ffffff', '#ff5a36')}${fish(200, '#ff7a3d', '#ffffff')}
      <g fill="#1c7a5a"><circle cx="86" cy="96" r="40"/><circle cx="430" cy="372" r="32"/></g><g fill="#0a3b45"><path d="M86 96 l40 -8 l-36 22z"/><path d="M430 372 l-32 6 l28 -18z"/></g>`;
  },
  // Flat app tile with a dot-matrix shelf.
  shelf() {
    const rows = ['XX....XX.', 'XX.XX.XX.', 'XX.XX.XX.', 'XX.XX.XX.', 'XX.XX.XX.', '.........', 'XXXXXXXXX'];
    const dots = rows.map((row, y) => [...row].map((cell, x) => cell === 'X' ? `<circle cx="${112 + x * 36}" cy="${100 + y * 36}" r="13" fill="#fff"/>` : `<circle cx="${112 + x * 36}" cy="${100 + y * 36}" r="13" fill="#fff" opacity=".12"/>`).join('')).join('');
    return `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0095ff"/><stop offset="1" stop-color="#0050a8"/></linearGradient></defs><rect width="512" height="512" fill="url(#bg)"/>${dots}`;
  },
};

// One entry per cover. `id` is the title ID for a game, or [titleId, add-on title]
// for DLC (the file is then named after its content ID, see coverFile).
export const COVERS = [
  { id: 'PPSA10001', motif: 'neon', title: ['NEON DRIFT'], sub: 'AFTERBURN', opts: { skew: -8, x: 70, fill: '#fff36b', subFill: '#00e5ff' } },
  { id: ['PPSA10001', 'Midnight Circuit Pack'], motif: 'neon', args: { hue: 150 }, title: ['MIDNIGHT', 'CIRCUIT'], sub: 'TRACK PACK', opts: { skew: -8, x: 70, size: 46 } },
  { id: ['PPSA10001', 'Chrome Legends Pack'], motif: 'neon', args: { hue: 250 }, title: ['CHROME', 'LEGENDS'], sub: 'CAR PACK', opts: { skew: -8, x: 70, size: 46 } },
  { id: 'PPSA10002', motif: 'tides', title: ['HOLLOW', 'TIDES'], opts: { size: 64, spacing: 6, weight: 300, fill: '#eafcff', y: 448, shadow: 'rgba(3,19,31,.7)' } },
  { id: 'PPSA10003', motif: 'crown', title: ['ASHEN CROWN'], sub: 'REFORGED', opts: { anchor: 'middle', x: 256, size: 52, fill: '#ffe2a8', spacing: 2, subFill: '#ff9d4d', y: 408 } },
  { id: ['PPSA10003', 'The Sunken Court'], motif: 'crown', args: { hue: 170 }, title: ['THE SUNKEN', 'COURT'], sub: 'EXPANSION', opts: { anchor: 'middle', x: 256, size: 44, y: 410 } },
  { id: ['PPSA10003', 'Ember Regalia Set'], motif: 'crown', args: { hue: 320 }, title: ['EMBER', 'REGALIA'], sub: 'ARMOR SET', opts: { anchor: 'middle', x: 256, size: 44, y: 410 } },
  { id: ['PPSA10003', 'Crownless Mode'], motif: 'crown', args: { hue: 60 }, title: ['CROWNLESS'], sub: 'CHALLENGE MODE', opts: { anchor: 'middle', x: 256, size: 48, y: 410 } },
  { id: 'PPSA10004', motif: 'stars', title: ['STARFALL', 'CARTOGRAPHER'], opts: { size: 42, weight: 800, spacing: 1, fill: '#ffe9a8', y: 452 } },
  { id: 'PPSA10005', motif: 'grid', title: ['GRIDLOCK'], sub: 'PROTOCOL', opts: { size: 68, fill: '#f9f871', subFill: '#27e0a3', y: 440, spacing: -2 } },
  { id: 'PPSA10006', motif: 'lantern', title: ['LUMEN'], sub: '& THE LANTERN THIEF', opts: { anchor: 'middle', x: 256, size: 72, fill: '#fff0b8', y: 420, spacing: 8, weight: 800, subFill: '#ffd98a' } },
  { id: 'PPSA10007', motif: 'engine', title: ['VERDANT', 'ENGINE'], opts: { size: 58, fill: '#f4ffe8', y: 452, shadow: 'rgba(7,43,32,.8)' } },
  { id: 'CUSA20001', motif: 'outlaws', title: ['RUSTBOUND', 'OUTLAWS'], opts: { anchor: 'middle', x: 256, size: 56, fill: '#ffe7a3', spacing: 3, y: 470, shadow: 'rgba(42,12,8,.9)' } },
  { id: ['CUSA20001', "Dead Man's Ledger"], motif: 'outlaws', args: { hue: 200 }, title: ["DEAD MAN'S", 'LEDGER'], opts: { anchor: 'middle', x: 256, size: 48, spacing: 3, y: 470 } },
  { id: 'CUSA20002', motif: 'paper', title: ['Paper', 'Kingdoms'], opts: { size: 58, fill: '#fff', y: 462, spacing: -1, shadow: 'rgba(60,30,90,.55)' } },
  { id: 'CUSA20003', motif: 'arcade', title: ['MIDNIGHT ARCADE'], sub: 'COLLECTION', opts: { anchor: 'middle', x: 256, size: 40, fill: '#fff', y: 470, spacing: 2, subFill: '#ff2e88', shadow: 'rgba(7,7,13,.9)' } },
  ...[['Pixel Legends Cabinet', ['PIXEL', 'LEGENDS'], 'CABINET'], ['Synthwave Soundtrack', ['SYNTHWAVE'], 'SOUNDTRACK'], ['Boss Rush Mode', ['BOSS RUSH'], 'GAME MODE'], ['CRT Filter Pack', ['CRT FILTER'], 'VISUAL PACK']].map(([name, lines, sub], index) => ({
    id: ['CUSA20003', name], motif: 'arcade', args: { hue: 70 + index * 70, controls: false }, title: lines, sub,
    opts: { anchor: 'middle', x: 256, size: 50, y: 430, spacing: 2, shadow: 'rgba(7,7,13,.9)' },
  })),
  { id: 'CUSA20004', motif: 'koi', title: ['Koi Garden'], sub: 'ZEN', opts: { anchor: 'middle', x: 256, size: 50, weight: 300, spacing: 3, fill: '#fff', y: 446, subFill: '#e7fffb', shadow: 'rgba(10,59,69,.7)' } },
  { id: 'PKGS00001', motif: 'shelf', title: ['SHELF COMPANION'], opts: { anchor: 'middle', x: 256, size: 34, y: 440, spacing: 3, shadow: 'rgba(0,50,110,.6)' } },
];

export function coverSvg(cover) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" font-family="Inter, sans-serif"><defs>${grain}</defs>${MOTIFS[cover.motif](cover.args || {})}
    <rect width="512" height="512" filter="url(#grain)"/>${title(cover.title, { sub: cover.sub || '', ...(cover.opts || {}) })}</svg>`;
}

// Games are looked up by title ID, add-ons by content ID (tools/make-fixtures.mjs).
export const coverFile = (id) => `${Array.isArray(id) ? makeContentId(id[0], id[1]) : id}.png`;

// Renders every cover into `outDir`; skips files that already exist.
export async function renderCovers(outDir, { executablePath } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const missing = COVERS.filter((cover) => !fs.existsSync(path.join(outDir, coverFile(cover.id))));
  if (!missing.length) return COVERS.length;
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: executablePath || process.env.CHROME || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 });
    const inter = fs.readFileSync(FONT).toString('base64');
    for (const cover of missing) {
      await page.setContent(`<!doctype html><style>
        @font-face{font-family:Inter;src:url(data:font/woff2;base64,${inter}) format('woff2-variations');font-weight:100 900}
        html,body{margin:0;background:#000}svg{display:block}</style>${coverSvg(cover)}`);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: path.join(outDir, coverFile(cover.id)), clip: { x: 0, y: 0, width: 512, height: 512 } });
    }
  } finally {
    await browser.close();
  }
  return COVERS.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = path.resolve(process.argv[2] || path.join(ROOT, '.demo', 'covers'));
  const count = await renderCovers(out);
  console.log(`${count} covers in ${out}`);
}
