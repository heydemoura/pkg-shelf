#!/usr/bin/env node
// Builds the PKG Shelf desktop app with electron-builder:
//
//   dist/PKG-Shelf-Setup-<version>.exe         Windows installer (per user, no admin)
//   dist/PKG-Shelf-<version>-x86_64.AppImage   Linux
//
//   node desktop/build.mjs [--windows] [--linux] [--version X.Y.Z] [--skip-web]
//
// Without --windows or --linux it builds for the system it runs on. The app
// is staged first in dist/desktop-app: the server, the built web app and
// this folder's main process (PKG Shelf has no run-time dependencies), so
// nothing else from the repository ends up in it. Needs `npm ci` in desktop/.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const DESKTOP = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(DESKTOP, '..');
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(DIST, 'desktop-app');
const require = createRequire(path.join(DESKTOP, 'package.json'));

const log = (message) => console.log(`[desktop] ${message}`);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${result.status})`);
}

// What the app needs at run time, and nothing else.
function stage(version) {
  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(path.join(STAGE, 'desktop'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'server'), path.join(STAGE, 'server'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'web', 'dist'), path.join(STAGE, 'web', 'dist'), { recursive: true });
  for (const file of ['main.mjs', 'lib.mjs', 'preload.cjs']) fs.copyFileSync(path.join(DESKTOP, file), path.join(STAGE, 'desktop', file));
  fs.cpSync(path.join(DESKTOP, 'icons'), path.join(STAGE, 'desktop', 'icons'), { recursive: true });
  for (const file of ['LICENSE', 'README.md']) fs.copyFileSync(path.join(ROOT, file), path.join(STAGE, file));
  const root = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(STAGE, 'package.json'), `${JSON.stringify({
    name: root.name,
    productName: 'PKG Shelf',
    version,
    description: 'PS4 and PS5 package library with direct install to consoles running PKG Manager',
    author: 'PKG Shelf',
    license: root.license,
    type: 'module',
    main: 'desktop/main.mjs',
    desktopName: 'pkg-shelf.desktop', // links the window to its menu entry on Linux
  }, null, 2)}\n`);
}

function config(electronVersion) {
  const icons = path.join(DESKTOP, 'icons');
  return {
    appId: 'io.github.heydemoura.pkgshelf',
    productName: 'PKG Shelf',
    copyright: 'GPL-3.0-or-later. Includes Electron (MIT).',
    electronVersion,
    directories: { output: DIST, buildResources: icons },
    files: ['**/*'],
    // Plain files: the parser runs in a worker thread and reads its
    // WebAssembly from disk; nothing gains from an archive here.
    asar: false,
    npmRebuild: false,
    publish: null,
    win: {
      target: [{ target: 'nsis', arch: ['x64'] }],
      icon: path.join(icons, 'pkg-shelf.ico'),
      // Puts PKG Shelf's icon and name on the program (rcedit; under Wine
      // when building on Linux). There is no certificate, so nothing is signed.
      signAndEditExecutable: true,
    },
    nsis: {
      oneClick: true,
      perMachine: false, // %LOCALAPPDATA%\Programs\PKG Shelf, no admin rights
      artifactName: 'PKG-Shelf-Setup-${version}.exe',
      shortcutName: 'PKG Shelf',
      uninstallDisplayName: 'PKG Shelf',
      deleteAppDataOnUninstall: false, // the library's settings and catalogue stay
    },
    linux: {
      target: [{ target: 'AppImage', arch: ['x64'] }],
      icon: path.join(icons, 'pkg-shelf.png'),
      category: 'Utility',
      synopsis: 'PS4 and PS5 package library',
      syncDesktopName: true,
      // Ubuntu 24.04 and later keep Electron's sandbox from starting inside
      // an AppImage. The window only ever shows PKG Shelf's own pages.
      executableArgs: ['--no-sandbox'],
      artifactName: 'PKG-Shelf-${version}-x86_64.AppImage',
    },
  };
}

async function main(argv) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const windows = argv.includes('--windows') || (!argv.includes('--linux') && process.platform === 'win32');
  const linux = argv.includes('--linux') || (!argv.includes('--windows') && process.platform === 'linux');
  if (!windows && !linux) throw new Error('Say what to build: --windows, --linux or both.');
  const version = option('--version') || JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) throw new Error(`Not a version: ${version}`);
  if (!argv.includes('--skip-web')) run(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', 'web'], { cwd: ROOT });
  if (!fs.existsSync(path.join(ROOT, 'web', 'dist', 'index.html'))) throw new Error('web/dist is missing: run npm run build');
  stage(version);
  const electronVersion = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8')).devDependencies.electron;
  const builder = require('electron-builder');
  const targets = new Map();
  if (windows) for (const [key, value] of builder.Platform.WINDOWS.createTarget('nsis', builder.Arch.x64)) targets.set(key, value);
  if (linux) for (const [key, value] of builder.Platform.LINUX.createTarget('AppImage', builder.Arch.x64)) targets.set(key, value);
  const outputs = await builder.build({ projectDir: STAGE, targets, config: config(electronVersion) });
  const artifacts = outputs.filter((file) => /\.(exe|AppImage)$/.test(file));
  for (const file of artifacts) log(`wrote ${path.relative(ROOT, file)} (${(fs.statSync(file).size / 1048576).toFixed(1)} MiB)`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`[desktop] ${error.stack || error.message}`);
  process.exit(1);
});
