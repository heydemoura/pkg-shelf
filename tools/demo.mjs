#!/usr/bin/env node
// Demo mode: PKG Shelf with a fictional library and simulated consoles, so the
// interface can be tried (and photographed) without a PS5 or a single real game.
//
//   node tools/demo.mjs [--port 8833] [--host 127.0.0.1] [--dir .demo] [--small]
//                       [--speed 60MiB] [--no-covers]
//
// It writes sparse fixture packages (a "41 GB" game takes a few hundred KiB on
// disk), starts two mock consoles that behave like PKG Manager and one that
// behaves like DBI on a Switch and one like a PS4 with GoldHEN, registers an address where nothing answers, and serves the normal web interface.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.js';
import { PACKAGE, PROJECT_ROOT } from '../server/config.js';
import { writeSwitchDemo } from './lib/switch-demo.mjs';
import { startMockConsole } from './mock-console.mjs';
import { startMockDbi } from './mock-dbi.mjs';
import { startMockPs4 } from './mock-ps4.mjs';
import { catalogueSeed, writeDemoLibrary } from './make-fixtures.mjs';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

// What each simulated console already has installed, by title ID and package kind.
const PRESETS = {
  pro: {
    name: 'PS5 Pro · Living Room',
    host: '127.0.0.11',
    storage: { internal: { free: 448.22 * GiB, total: 1858.37 * GiB }, nvme: { free: 1116 * GiB, total: 1863 * GiB } },
    installed: [
      ['PPSA10001', 'base'], ['PPSA10001', 'dlc', 'Midnight Circuit Pack'],
      ['PPSA10002', 'base'], ['PPSA10002', 'update'],
      ['CUSA20001', 'base'], ['CUSA20001', 'update'],
      ['CUSA20004', 'base'],
    ],
  },
  slim: {
    name: 'PS5 Slim · Bedroom',
    host: '127.0.0.12',
    storage: { internal: { free: 96.4 * GiB, total: 825.2 * GiB } },
    installed: [['PPSA10004', 'base'], ['CUSA20002', 'base']],
  },
  switch: { name: 'Switch · Living Room', host: '127.0.0.14' },
  ps4: { name: 'PS4 Pro · Den', host: '127.0.0.15' },
  // Registered but never started: shows the offline state.
  office: { name: 'PS5 · Office', host: '127.0.0.13' },
};

function seedFor(catalogue, wanted) {
  const entries = wanted.map(([titleId, kind, title]) => catalogue.find((entry) => entry.titleId === titleId && entry.kind === kind && (!title || entry.title === title))).filter(Boolean);
  return catalogueSeed(entries);
}

// 127.0.0.x aliases work out of the box on Linux; elsewhere fall back to ports on 127.0.0.1.
async function startConsole(preset, catalogue, options) {
  const base = { name: preset.name, storage: preset.storage, ...seedFor(catalogue, preset.installed || []), log: false, ...options };
  try {
    return await startMockConsole({ ...base, host: preset.host, port: 8844, wsPort: 18842, loaderPort: 9021 });
  } catch (error) {
    if (!['EADDRNOTAVAIL', 'EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    return startMockConsole({ ...base, host: '127.0.0.1', port: 0, wsPort: 0, loaderPort: 0 });
  }
}

async function startDbi(speed) {
  const options = { speed, finishMs: 1500, sticky: true };
  try {
    return await startMockDbi({ ...options, host: PRESETS.switch.host, port: 5000 });
  } catch (error) {
    if (!['EADDRNOTAVAIL', 'EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    return startMockDbi(options);
  }
}

async function startPs4(speed, catalogue) {
  const game = catalogue.find((entry) => entry.titleId === 'CUSA20002' && entry.kind === 'base');
  const options = { speed, installed: game ? { [`/user/app/${game.titleId}/app.pkg`]: game.size } : {} };
  try {
    return await startMockPs4({ ...options, host: PRESETS.ps4.host, port: 2121 });
  } catch (error) {
    if (!['EADDRNOTAVAIL', 'EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    return startMockPs4(options);
  }
}

export async function startDemo({
  dir = path.join(PROJECT_ROOT, '.demo'), host = '127.0.0.1', port = 8833, small = false, covers = true,
  speed = 60 * MiB, reset = true, consoles: registerConsoles = true, library: configureLibrary = true, switch: withSwitch = true, parser, mock = {},
} = {}) {
  const libraryDir = path.join(dir, 'library');
  const dataDir = path.join(dir, 'data');
  const coversDir = path.join(dir, 'covers');
  if (reset) fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  // Hand-drawn SVG covers need a headless Chromium; without one the fixture
  // generator paints its own procedural art.
  let icons;
  if (covers) {
    try {
      const { renderCovers } = await import('./demo-covers.mjs');
      await renderCovers(coversDir);
      icons = coversDir;
    } catch (error) {
      console.warn(`[demo] using procedural covers (${error.message.split('\n')[0]})`);
    }
  }
  const catalogue = await writeDemoLibrary(libraryDir, { small, icons });
  const switchKeys = path.join(dir, 'prod.keys');
  if (withSwitch) await writeSwitchDemo(libraryDir, switchKeys);

  const pro = await startConsole(PRESETS.pro, catalogue, { speed, ...mock });
  const slim = await startConsole(PRESETS.slim, catalogue, { speed, ...mock });
  const dbi = withSwitch ? await startDbi(speed) : null;
  const ps4 = await startPs4(speed, catalogue);
  const app = await createApp({
    host, port, dataDir, webDir: path.join(PROJECT_ROOT, 'web', 'dist'), initialLibraryPaths: configureLibrary ? [libraryDir] : [], version: PACKAGE.version, switchKeys: withSwitch ? switchKeys : '',
  }, { parser });
  const address = await app.listen();

  const registered = {};
  if (registerConsoles && app.consoles.list().length === 0) {
    registered.pro = app.consoles.create({ name: PRESETS.pro.name, host: pro.host, port: pro.port, loaderPort: pro.loaderPort });
    registered.slim = app.consoles.create({ name: PRESETS.slim.name, host: slim.host, port: slim.port, loaderPort: slim.loaderPort });
    if (dbi) registered.switch = app.consoles.create({ type: 'switch', name: PRESETS.switch.name, host: dbi.host, port: dbi.port });
    registered.ps4 = app.consoles.create({ type: 'ps4', name: PRESETS.ps4.name, host: ps4.host, port: ps4.port });
    registered.office = app.consoles.create({ name: PRESETS.office.name, host: PRESETS.office.host, port: 8844 });
  }

  return {
    app, catalogue, libraryDir, dataDir, registered,
    url: `http://${host === '0.0.0.0' ? 'localhost' : host}:${address.port}`,
    mocks: { pro, slim },
    dbi,
    ps4,
    presets: PRESETS,
    async stop() {
      await app.close();
      await Promise.all([pro.close(), slim.close(), dbi?.close(), ps4.close()]);
    },
  };
}

function parseSize(text) {
  const match = /^([\d.]+)\s*(k|m|g)?i?b?$/i.exec(String(text).trim());
  if (!match) throw new Error(`Cannot read size "${text}"`);
  return Number(match[1]) * ({ k: 1024, m: MiB, g: GiB }[(match[2] || '').toLowerCase()] || 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node tools/demo.mjs [--port 8833] [--host 127.0.0.1] [--dir .demo] [--small] [--speed 60MiB] [--no-covers]');
    process.exit(0);
  }
  const demo = await startDemo({
    dir: path.resolve(value('--dir', path.join(PROJECT_ROOT, '.demo'))),
    host: value('--host', '127.0.0.1'),
    port: Number(value('--port', 8833)),
    small: args.includes('--small'),
    covers: !args.includes('--no-covers'),
    speed: parseSize(value('--speed', '60MiB')),
  });
  console.log(`PKG Shelf demo: ${demo.url}`);
  console.log(`  ${demo.catalogue.length} fixture packages in ${demo.libraryDir}`);
  for (const [key, mock] of Object.entries(demo.mocks)) console.log(`  mock console "${PRESETS[key].name}": ${mock.url}`);
  console.log('  Ctrl+C to stop');
  const stop = async () => {
    await demo.stop().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
