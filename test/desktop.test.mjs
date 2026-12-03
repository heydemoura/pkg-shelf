// Desktop mode (--desktop), as the Windows app and the AppImage run PKG Shelf:
// a second start shows the running one instead of failing, Settings can stop
// it, and the folder browser lists where browsing can start over.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../server/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('--desktop opens the browser unless --no-open', () => {
  assert.deepEqual(pick(loadConfig([], {})), { desktop: false, open: false });
  assert.deepEqual(pick(loadConfig(['--desktop'], {})), { desktop: true, open: true });
  assert.deepEqual(pick(loadConfig(['--desktop', '--no-open'], {})), { desktop: true, open: false });
  assert.deepEqual(pick(loadConfig(['--no-open'], {})), { desktop: false, open: false });
});
const pick = ({ desktop, open }) => ({ desktop, open });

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

test('a second desktop start shows the running PKG Shelf; Settings can stop it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-desktop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const args = ['--desktop', '--no-open', '--host', '127.0.0.1', '--port', String(port), '--data', path.join(dir, 'data')];
  const first = run(args);
  t.after(() => first.child.kill());
  await first.ready;
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await (await fetch(`${base}/api/meta`)).json()).desktop, true);
  assert.match(first.output(), /Settings > Stop PKG Shelf/);

  // Started again: no error, no second server, the data left alone.
  const second = run(args);
  assert.equal(await second.exit, 0);
  assert.match(second.output(), new RegExp(`PKG Shelf is already running: http://localhost:${port}`));

  // A plain (non-desktop) start on a busy port still says so.
  const plain = run(['--host', '127.0.0.1', '--port', String(port), '--data', path.join(dir, 'other')]);
  assert.equal(await plain.exit, 1);
  assert.match(plain.output(), /already in use/);

  // The folder browser offers where to start over (the drives on Windows).
  const listing = await (await fetch(`${base}/api/fs?path=${encodeURIComponent(dir)}`)).json();
  assert.deepEqual(listing.roots, process.platform === 'win32' ? listing.roots : ['/']);

  // Settings > Stop PKG Shelf ends the process after answering.
  const stop = await fetch(`${base}/api/app/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.deepEqual(await stop.json(), { ok: true });
  assert.equal(await first.exit, 0);
  assert.match(first.output(), /Stopping/);
});

test('without --desktop there is nothing to stop', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-desktop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const server = run(['--host', '127.0.0.1', '--port', String(port), '--data', path.join(dir, 'data')]);
  t.after(() => server.child.kill());
  await server.ready;
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await (await fetch(`${base}/api/meta`)).json()).desktop, false);
  assert.equal((await fetch(`${base}/api/app/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 404);
});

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
