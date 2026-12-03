// Renders the app icons in web/public/icons, and the desktop app icons in
// desktop/icons, from the logo, web/public/favicon.svg, with Chromium
// (playwright-core, a dev dependency):
//
//   npm run icons          (CHROME=/path/to/chrome if playwright has no browser)
//
// - icon-*.png: the logo as it is, rounded with transparent corners ("any").
// - maskable-*.png: full-bleed blue with the dots inside the safe zone (the
//   middle 80% circle), for launchers that crop icons to their own shape.
// - apple-touch-icon.png: full-bleed and opaque; iOS rounds it itself.
// - desktop/icons/pkg-shelf.ico (Windows, 16-256 px) and pkg-shelf.png
//   (Linux and the window, 512 px): the logo as it is.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'web', 'public', 'icons');
const DESKTOP = path.join(ROOT, 'desktop', 'icons');
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];

// An .ico holding PNG images, one per size (Windows Vista and later).
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // icon
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, index) => {
    const entry = 6 + 16 * index;
    header.writeUInt8(size >= 256 ? 0 : size, entry); // 0 means 256
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    header.writeUInt16LE(1, entry + 4); // planes
    header.writeUInt16LE(32, entry + 6); // bits per pixel
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map(({ png }) => png)]);
}
const logo = fs.readFileSync(path.join(ROOT, 'web', 'public', 'favicon.svg'), 'utf8');
const dots = /<g fill="#fff">[\s\S]*?<\/g>/.exec(logo)[0];
const BLUE = /<rect[^>]*fill="(#[0-9a-f]{6})"/i.exec(logo)[1];

// The dots span x 3..63 and y 13..55 of the 64-unit logo; centred and scaled.
const fullBleed = (scale) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${BLUE}"/><g transform="translate(32 32) scale(${scale}) translate(-33 -34)">${dots}</g></svg>`;
const ICONS = [
  { file: 'icon-192.png', size: 192, svg: logo, transparent: true },
  { file: 'icon-512.png', size: 512, svg: logo, transparent: true },
  // Corner of the dots at scale 0.66: 0.66 * 36.6 = 24.2 units from the centre, inside the 25.6-unit safe circle.
  { file: 'maskable-192.png', size: 192, svg: fullBleed(0.66) },
  { file: 'maskable-512.png', size: 512, svg: fullBleed(0.66) },
  { file: 'apple-touch-icon.png', size: 180, svg: fullBleed(0.8) },
];

function findChromium() {
  const candidates = [process.env.CHROME, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    for (const entry of fs.readdirSync(cache).sort().reverse()) {
      if (entry.startsWith('chromium_headless_shell-')) candidates.push(path.join(cache, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
    }
  } catch {}
  return candidates.find((candidate) => candidate && fs.existsSync(candidate));
}

const executablePath = findChromium();
const browser = await chromium.launch(executablePath ? { executablePath } : {});
const render = async (svgSource, size, transparent) => {
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  const svg = svgSource.replace('<svg ', `<svg width="${size}" height="${size}" `);
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`);
  const png = await page.screenshot({ omitBackground: transparent, clip: { x: 0, y: 0, width: size, height: size } });
  await page.close();
  return png;
};
try {
  fs.mkdirSync(OUT, { recursive: true });
  for (const icon of ICONS) {
    fs.writeFileSync(path.join(OUT, icon.file), await render(icon.svg, icon.size, Boolean(icon.transparent)));
    console.log(`web/public/icons/${icon.file} (${icon.size}x${icon.size})`);
  }
  fs.mkdirSync(DESKTOP, { recursive: true });
  const images = [];
  for (const size of ICO_SIZES) images.push({ size, png: await render(logo, size, true) });
  fs.writeFileSync(path.join(DESKTOP, 'pkg-shelf.ico'), ico(images));
  fs.writeFileSync(path.join(DESKTOP, 'pkg-shelf.png'), await render(logo, 512, true));
  console.log(`desktop/icons/pkg-shelf.ico (${ICO_SIZES.join(', ')} px), pkg-shelf.png (512 px)`);
} finally {
  await browser.close();
}
