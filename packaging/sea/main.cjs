'use strict';
// PKG Shelf as one program: a copy of Node.js with PKG Shelf inside (a Node.js
// "single executable application", built by packaging/build.mjs). On start it
// unpacks the app into the user's app-data folder, once per build, then runs
// it in desktop mode like any Node.js install would:
//
//   Windows: %LOCALAPPDATA%\PKG Shelf\app\<build>\   the app
//            %LOCALAPPDATA%\PKG Shelf\data\          settings, catalogue, icons
//
// The embedded main script can only load Node's built-in modules, so the app
// is started through a small CommonJS file unpacked with it (start.cjs).
const sea = require('node:sea');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const MAGIC = 'PKSHPAK1';

// Where PKG Shelf keeps its files for this user.
function homeFolder(env = process.env, platform = process.platform) {
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'PKG Shelf');
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'pkg-shelf');
}

// The app archive (see packaging/build.mjs): brotli of
// MAGIC, header length (u32 LE), header JSON { files: [[path, size, mode]] }, contents.
function unpack(compressed, target) {
  const raw = zlib.brotliDecompressSync(compressed);
  if (raw.toString('latin1', 0, 8) !== MAGIC) throw new Error('The app inside this program is damaged.');
  const headerLength = raw.readUInt32LE(8);
  const { files } = JSON.parse(raw.toString('utf8', 12, 12 + headerLength));
  let offset = 12 + headerLength;
  for (const [name, size, mode] of files) {
    if (path.isAbsolute(name) || name.split('/').includes('..')) throw new Error(`Bad file in the app: ${name}`);
    const file = path.join(target, ...name.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, raw.subarray(offset, offset + size), { mode });
    offset += size;
  }
  return files.length;
}

// The app folder for this build, unpacked if it is not there yet. Two copies
// starting at once each unpack to their own temporary folder; one wins.
function install(home, build, pack) {
  const apps = path.join(home, 'app');
  const folder = path.join(apps, build.id);
  if (fs.existsSync(path.join(folder, '.complete'))) return folder;
  const temporary = `${folder}.${process.pid}.tmp`;
  fs.rmSync(temporary, { recursive: true, force: true });
  unpack(pack(), temporary);
  fs.writeFileSync(path.join(temporary, '.complete'), `${build.version}\n`);
  try {
    fs.renameSync(temporary, folder);
  } catch (error) {
    fs.rmSync(temporary, { recursive: true, force: true });
    if (!fs.existsSync(path.join(folder, '.complete'))) throw error;
  }
  // Copies from older builds go (best effort: one may still be running).
  for (const entry of fs.readdirSync(apps)) {
    if (entry !== build.id && !entry.endsWith('.tmp')) fs.rm(path.join(apps, entry), { recursive: true, force: true }, () => {});
  }
  return folder;
}

// The arguments PKG Shelf gets: desktop mode, and the data folder unless one is given.
function arguments_(argv, env, home) {
  const given = (flag) => argv.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
  const extra = ['--desktop'];
  if (!given('--data') && !env.PKGSHELF_DATA) extra.push('--data', path.join(home, 'data'));
  return [...extra, ...argv];
}

function waitForEnter() {
  if (!process.stdin.isTTY) return Promise.resolve();
  process.stdout.write('\nPress Enter to close this window.');
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('data', resolve);
  });
}

async function main() {
  process.title = 'PKG Shelf';
  const build = JSON.parse(sea.getAsset('build.json', 'utf8'));
  const home = homeFolder();
  const folder = install(home, build, () => Buffer.from(sea.getAsset('app.pack')));
  const entry = path.join(folder, 'server', 'index.js');
  process.argv = [process.argv[0], entry, ...arguments_(process.argv.slice(2), process.env, home)];
  process.env.PKGSHELF_PAUSE_ON_ERROR = '1'; // see server/index.js
  const start = path.join(folder, 'start.cjs');
  await createRequire(start)(start)(pathToFileURL(entry).href);
}

if (sea.isSea()) {
  main().catch(async (error) => {
    console.error(`PKG Shelf could not start: ${error.stack || error.message}`);
    await waitForEnter();
    process.exit(1);
  });
} else {
  module.exports = { MAGIC, homeFolder, unpack, install, arguments: arguments_ };
}
