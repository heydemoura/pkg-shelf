// The desktop app's own logic (desktop/lib.mjs: where its files go, which
// options reach the server, ports, the window's place) and the server parts
// it relies on (the folder browser, the platform in /api/meta). The window
// itself is Electron's; release builds start it on Windows and Linux.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataFolder, homeFolder, networkAddresses, portsToTry, serverArguments, windowBounds } from '../desktop/lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the app keeps its files where the first builds did', () => {
  assert.equal(homeFolder({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'win32'), 'C:\\Users\\me\\AppData\\Local\\PKG Shelf');
  assert.equal(dataFolder('C:\\Users\\me\\AppData\\Local\\PKG Shelf', 'win32'), 'C:\\Users\\me\\AppData\\Local\\PKG Shelf\\data');
  assert.equal(homeFolder({ XDG_DATA_HOME: '/home/me/.data' }, 'linux'), '/home/me/.data/pkg-shelf');
  assert.equal(dataFolder('/home/me/.data/pkg-shelf', 'linux'), '/home/me/.data/pkg-shelf');
});

test('PKG Shelf options reach the server; Electron and Chromium switches do not', () => {
  const data = '/home/me/.local/share/pkg-shelf';
  assert.deepEqual(serverArguments([], { env: {}, data }), ['--data', data]);
  assert.deepEqual(serverArguments(['--no-sandbox', '--port', '9000', '--enable-features=X', '--library=/games', '--trust-proxy', '10.0.0.2'], { env: {}, data }),
    ['--port', '9000', '--library=/games', '--trust-proxy', '10.0.0.2', '--data', data]);
  assert.deepEqual(serverArguments(['--data', '/elsewhere'], { env: {}, data }), ['--data', '/elsewhere']);
  assert.deepEqual(serverArguments([], { env: { PKGSHELF_DATA: '/env' }, data }), []);
  assert.deepEqual(serverArguments(['--clear-password'], { env: {}, data }), ['--clear-password', '--data', data]);
  assert.deepEqual(serverArguments(['--port'], { env: {}, data }), ['--data', data], 'a flag without its value is dropped');
});

test('another PKG Shelf on the port: the next ten, then any free one', () => {
  assert.deepEqual(portsToTry(8833), [8833, 8834, 8835, 8836, 8837, 8838, 8839, 8840, 8841, 8842, 8843, 0]);
  assert.deepEqual(portsToTry(65534), [65534, 65535, 0]);
  assert.deepEqual(portsToTry(0), [0]);
});

test('the window comes back where it was, and always fits its screen', () => {
  const screens = [{ x: 0, y: 0, width: 1920, height: 1040 }];
  assert.deepEqual(windowBounds(null, screens), { width: 1280, height: 860 });
  assert.deepEqual(windowBounds(null, [{ x: 0, y: 0, width: 1280, height: 752 }]), { width: 1280, height: 752 }, 'a small screen: a smaller first window');
  assert.deepEqual(windowBounds({ x: 100, y: 80, width: 1000, height: 700 }, screens), { x: 100, y: 80, width: 1000, height: 700 });
  assert.deepEqual(windowBounds({ x: 2500, y: 80, width: 1000, height: 700 }, screens), { width: 1000, height: 700 }, 'a screen that is gone');
  assert.deepEqual(windowBounds({ x: 10, y: 10, width: 200, height: 100 }, screens), { x: 10, y: 10, width: 420, height: 560 }, 'never smaller than the minimum');
  assert.deepEqual(windowBounds({ x: 0, y: 0, width: 2500, height: 1400 }, screens), { x: 0, y: 0, width: 1920, height: 1040 }, 'never bigger than the screen');
});

test('addresses for other devices: the network ones, not loopback', () => {
  const interfaces = { lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }], eth0: [{ family: 'IPv4', address: '192.168.0.20', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }] };
  assert.deepEqual(networkAddresses(8833, interfaces), ['http://192.168.0.20:8833']);
});

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Runs server/index.js; `ready` resolves once it prints its address, `exit` when it ends.
function run(args) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PKGSHELF_HLTB_URL: '' } });
  let output = '';
  const exit = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const ready = new Promise((resolve, reject) => {
    const check = (chunk) => {
      output += chunk;
      if (/http:\/\/\S+:\d+/.test(output)) resolve();
    };
    child.stdout.on('data', check);
    child.stderr.on('data', check);
    exit.then(() => reject(new Error(`exited early: ${output}`)));
  });
  ready.catch(() => {}); // runs that are expected to exit never get ready
  return { child, ready, exit, output: () => output };
}

test('the folder browser skips linked folders that cannot be opened', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-desktop-'));
  const browse = path.join(dir, 'browse');
  fs.mkdirSync(path.join(browse, 'Games'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'locked'));
  fs.chmodSync(path.join(dir, 'locked'), 0o000); // like Windows' "Application Data" links
  fs.symlinkSync(path.join(dir, 'locked'), path.join(browse, 'Locked link'));
  fs.symlinkSync(path.join(browse, 'Games'), path.join(browse, 'Games link'));
  t.after(() => {
    fs.chmodSync(path.join(dir, 'locked'), 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await freePort();
  const server = run(['--host', '127.0.0.1', '--port', String(port), '--data', path.join(dir, 'data')]);
  t.after(() => server.child.kill());
  await server.ready;
  const base = `http://127.0.0.1:${port}`;
  const listing = await (await fetch(`${base}/api/fs?path=${encodeURIComponent(browse)}`)).json();
  assert.deepEqual(listing.folders.map((folder) => folder.name), ['Games', 'Games link']);
  assert.equal((await (await fetch(`${base}/api/meta`)).json()).platform, process.platform);
});
