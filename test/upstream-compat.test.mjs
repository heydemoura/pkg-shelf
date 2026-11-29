// Compatibility of PKG Shelf's uploader with the real console-side code.
//
// Builds a small host harness (test/upstream/live_server.c) from an actual
// PKG Manager checkout - the unmodified ws_upload.c, ws_stream.c and
// stream_server.c plus upstream's PS5 installer simulator - and lets
// server/installs/transfer.js push a file into it. The harness replays the
// installer's read pattern and then compares every byte with the source.
//
// Needs a C compiler and the upstream sources, so it only runs when asked:
//   PKG_MANAGER_SRC=/path/to/ps5-pkg-manager node --test test/upstream-compat.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LiveUpload } from '../server/installs/transfer.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = process.env.PKG_MANAGER_SRC || '';
const hasCompiler = spawnSync('cc', ['--version']).status === 0;
const skip = !SRC ? 'set PKG_MANAGER_SRC to a ps5-pkg-manager checkout' : !hasCompiler ? 'no C compiler' : false;

const UPSTREAM_SOURCES = [
  'src/multipart.c', 'src/pkg_parser.c', 'src/pkg_scanner.c', 'src/pkg_cache.c', 'src/miniz.c', 'src/installer.c',
  'src/install_queue.c', 'src/stream_server.c', 'src/stream_debug_log.c', 'src/debug_log_retention.c', 'src/notification.c',
  'src/app_info.c', 'src/icon_blurhash.c', 'src/leftovers.c', 'src/app_diag.c', 'src/sqlite3.c', 'src/ws_upload.c',
  'src/ws_stream.c', 'tests/ps5_sim.c',
];

let work = '';
let harness = '';

test.before(() => {
  if (skip) return;
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-upstream-'));
  harness = path.join(work, 'live_server');
  const build = spawnSync('cc', [
    '-O1', '-w', `-I${path.join(SRC, 'include')}`, `-I${path.join(SRC, 'tests')}`,
    '-DSQLITE_OMIT_LOAD_EXTENSION', '-DSQLITE_THREADSAFE=2', '-DSQLITE_OMIT_WAL',
    '-o', harness, path.join(HERE, 'upstream', 'live_server.c'), ...UPSTREAM_SOURCES.map((file) => path.join(SRC, file)),
    '-lpthread', '-lm', '-ldl',
  ], { encoding: 'utf8' });
  assert.equal(build.status, 0, `harness build failed:\n${build.stderr}`);
});

test.after(() => {
  if (work) fs.rmSync(work, { recursive: true, force: true });
});

function freePort() {
  return new Promise((resolve, reject) => {
    import('node:net').then(({ default: net }) => {
      const server = net.createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
    });
  });
}

async function pushThroughUpstream({ size, slots }) {
  const file = path.join(work, `payload-${size}-${slots}.pkg`);
  fs.writeFileSync(file, crypto.randomBytes(size));
  const owner = crypto.randomBytes(32).toString('hex');
  const port = await freePort();
  const child = spawn(harness, [file, String(port), String(slots), owner], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on('close', resolve));
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const match = /^READY (\S+) (\d+)$/m.exec(stdout);
      if (match) resolve({ sid: match[1], wsPort: Number(match[2]) });
    });
    exited.then(() => reject(new Error(`harness exited early:\n${stdout}\n${stderr}`)));
  });

  const { sid, wsPort } = await ready;
  const handle = await fs.promises.open(file, 'r');
  let transportError = null;
  let acked = 0;
  const upload = new LiveUpload({
    url: `ws://127.0.0.1:${wsPort}/ws/upload`,
    file: handle,
    size,
    filename: path.basename(file),
    owner,
    sessionId: sid,
    onProgress: (sent) => { acked = sent; },
    onEnd: (error) => { transportError = error; },
  });
  try {
    await upload.start();
    const code = await exited;
    const result = Object.fromEntries((/^RESULT (.*)$/m.exec(stdout)?.[1] || '').split(' ').map((pair) => pair.split('=')));
    const status = JSON.parse(/^STATUS (.*)$/m.exec(stdout)?.[1] || '{}');
    return { code, result, status, acked, transportError, stdout, stderr };
  } finally {
    upload.stop();
    await handle.close();
    child.kill();
    fs.rmSync(file, { force: true });
  }
}

const cases = [
  { name: 'whole package fits the RAM window', size: 6 * 1024 * 1024 + 4321, slots: 64 },
  { name: 'small RAM window forces seeks, evictions and resends', size: 37 * 1024 * 1024 + 1234, slots: 8 },
  { name: 'minimal RAM window', size: 12 * 1024 * 1024 + 7, slots: 4 },
  { name: 'package smaller than one segment', size: 300 * 1024 + 11, slots: 64 },
];

for (const { name, size, slots } of cases) {
  test(`upstream ws_upload.c accepts PKG Shelf's uploader: ${name}`, { skip, timeout: 120000 }, async () => {
    const run = await pushThroughUpstream({ size, slots });
    const context = `\n${run.stdout}\n${run.stderr.slice(-2000)}`;
    assert.equal(run.result.error, undefined, context);
    assert.equal(run.result.replay_rc, '0', context);
    assert.equal(run.result.failures, '0', context);
    assert.equal(run.result.mismatches, '0', context);
    assert.equal(Number(run.result.verified), size, context);
    assert.equal(Number(run.result.delivered) >= size, true, context);
    assert.equal(run.code, 0, context);
    assert.equal(run.acked, size, 'every byte acknowledged');
  });
}
