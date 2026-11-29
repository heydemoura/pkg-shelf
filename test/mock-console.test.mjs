// SPDX-License-Identifier: GPL-3.0-or-later
// End-to-end checks of tools/mock-console.mjs, driven the way the PKG Manager
// web UI drives a console (tools/lib/reference-uploader.mjs) plus raw-socket
// probes of the upload protocol.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startMockConsole, normalizeVersion, compareVersions, internals } from '../tools/mock-console.mjs';
import { createReferenceUploader } from '../tools/lib/reference-uploader.mjs';
import { buildLiveOracle, runLiveOracle } from '../tools/lib/oracle.mjs';
import { RawWs } from '../tools/lib/raw-ws.mjs';

const MiB = 1024 * 1024;
const OWNER = 'a'.repeat(64);
let tmp;
const fileCache = new Map();

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-shelf-mock-'));
  // Also on exit: a filtered run may never reach the after() hook.
  process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A file of random bytes plus the metadata an uploader would send for it. */
function randomFile(size, meta = {}) {
  if (!fileCache.has(size)) {
    const data = crypto.randomBytes(size);
    const filePath = path.join(tmp, `random-${size}.pkg`);
    fs.writeFileSync(filePath, data);
    fileCache.set(size, { path: filePath, size, sha256: crypto.createHash('sha256').update(data).digest('hex') });
  }
  return {
    ...fileCache.get(size), titleId: 'PPSA10001', title: 'Neon Drift: Afterburn',
    contentId: 'UP9000-PPSA10001_00-NEONDRIFTAFTERBN', kind: 'base', version: 'v1.00', ...meta,
  };
}

/** A mock tuned for tests: unthrottled, short delays; closed when the test ends. */
async function fast(t, options = {}) {
  const mock = await startMockConsole({ speed: 0, finalizeMs: 30, tickMs: 20, checkingMs: 0, cancelCleanupMs: 40, ...options });
  t.after(() => mock.close());
  return mock;
}

function uploaderFor(t, mock, options = {}) {
  const uploader = createReferenceUploader({ url: mock.url, pollMs: 40, statusPollMs: 25, heartbeatMs: 1000, ...options });
  t.after(() => uploader.close());
  return uploader;
}

async function call(mock, pathname, body, headers) {
  const init = body === undefined ? {} : {
    method: 'POST',
    headers: headers || { 'Content-Type': 'application/json' },
    body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  };
  const response = await fetch(mock.url + pathname, init);
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, text, json, headers: response.headers };
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function until(check, timeoutMs = 5000, what = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(15);
  }
}

const job = (overrides = {}) => ({
  owner: OWNER, file_key: `file-${crypto.randomUUID()}`, title_id: 'PPSA10001', title_name: 'Neon Drift: Afterburn',
  content_id: 'UP9000-PPSA10001_00-NEONDRIFTAFTERBN', kind: 'base', version: 'v1.00', total_bytes: 3 * MiB, ...overrides,
});

/** Enqueue one job, wait for its turn and open an upload session over REST. */
async function openSession(mock, overrides = {}, filename = 'game.pkg') {
  const request = job(overrides);
  const added = await call(mock, '/api/queue', { jobs: [request] });
  assert.equal(added.status, 200, added.text);
  const id = added.json.ids[0];
  await mock.waitForJob(id, 'preparing', 3000);
  const init = await call(mock, '/api/upload/init', { filename, total: request.total_bytes, owner: request.owner, queue_id: id, title_name: request.title_name });
  assert.equal(init.status, 200, init.text);
  return { id, request, filename, sid: init.json.session_id, wsPort: init.json.ws_port };
}

async function authorize(mock, session) {
  const ws = await RawWs.connect(session.wsPort);
  ws.send({ op: 'init', filename: session.filename, total: session.request.total_bytes, owner: session.request.owner, session_id: session.sid });
  const ready = await ws.next();
  assert.equal(ready.op, 'ready', JSON.stringify(ready));
  return { ws, ready };
}

// ───────────────────────── differential test against upstream C ─────────────────────────

/** Deterministic script of cache operations in the language of tools/lib/live-oracle.c. */
function cacheScript(seed, { total, slots, operations }) {
  let state = seed >>> 0 || 1;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const pick = (n) => Math.floor(rand() * n);
  const nsegs = Math.ceil(total / MiB);
  const script = [`C ${total} ${slots}`];
  let cursor = 0;
  while (script.length < operations) {
    const roll = rand();
    if (roll < 0.5) {
      // A reader moving forward, usually fed just in time by the uploader.
      const length = 1 + pick(roll < 0.1 ? 65536 : 2 * MiB + 4096);
      const first = Math.floor(cursor / MiB);
      const last = Math.min(nsegs - 1, Math.floor((cursor + length - 1) / MiB));
      for (let seg = first; seg <= last; seg++) if (rand() < 0.85) script.push(`W ${seg}`);
      script.push(`R ${cursor} ${length}`);
      if (rand() < 0.9) cursor += length;
      if (cursor >= total) cursor = pick(2) ? 0 : 65536;
    } else if (roll < 0.62) {
      cursor = pick(nsegs) * MiB + pick(3) * 65536; // far seek
      script.push(`R ${Math.min(cursor, total - 1)} ${1 + pick(MiB)}`);
    } else if (roll < 0.86) {
      script.push(`W ${pick(nsegs + 1)}`); // speculative, repeated or out-of-range uploads
    } else if (roll < 0.95) {
      script.push(`U ${pick(nsegs)}`);
    } else if (roll < 0.97) {
      script.push(`X ${pick(nsegs) * MiB + (pick(2) ? 0 : 512)} ${1 + pick(2 * MiB)}`); // malformed ranges
    } else if (roll < 0.985) {
      script.push('F');
    } else {
      script.push(`R ${total - 1 - pick(4096)} ${1 + pick(8192)}`); // reads clipped at the end of the file
    }
  }
  script.push('F', `R 0 65536`, 'A', `W 1`, `R 0 65536`, 'K', `W 0`, 'R 0 1', `C ${total} ${slots}`, 'W 0', 'R 0 4096', 'K');
  return script;
}

/** The same script against the JavaScript port, printing state exactly like live-oracle.c. */
async function replayCache(script) {
  const { LiveCache, SEG } = internals;
  const stats = { evictions: 0, unread_evictions: 0, duplicate_segments: 0, reloaded_segments: 0 };
  const ctx = { slots: 64, log() {}, stats, liveTimeoutMs: 1000, seekResendMs: 2000 };
  let live = new LiveCache(ctx);
  // live-oracle.c: byte = offset * 31 + segment * 7, i.e. a 256-byte period shifted per segment.
  const pattern = (length, offset) => {
    const buffer = Buffer.allocUnsafe(length);
    const period = Buffer.allocUnsafe(256);
    for (let at = 0; at < length;) {
      const position = offset + at;
      const seg = Math.floor(position / SEG);
      const end = Math.min(length, at + (seg + 1) * SEG - position);
      for (let i = 0; i < 256; i++) period[i] = (((position + i) & 0xff) * 31 + seg * 7) & 0xff;
      buffer.fill(period, at, end);
      at = end;
    }
    return buffer;
  };
  const bits = (flags, n) => Array.from({ length: n }, (_, i) => (flags[i] ? '1' : '0')).join('');
  const lines = [];
  for (const line of script) {
    const [op, a = 0, b = 0] = line.split(' ').map((part, i) => (i ? Number(part) : part));
    let result;
    if (op === 'C') {
      live = new LiveCache(ctx);
      ctx.slots = b;
      result = `C ${live.create('oracle.pkg', a).rc}`;
    } else if (op === 'W') {
      result = `W ${live.tryWrite(a * SEG, pattern(live.active ? live.segLen(a) : 0, a * SEG))}`;
    } else if (op === 'X') {
      result = `X ${live.tryWrite(a, pattern(b, a))}`;
    } else if (op === 'R') {
      let missing = -1;
      if (live.active && a < live.total) {
        const count = Math.min(b, live.total - a);
        for (let seg = Math.floor(a / SEG); seg <= Math.floor((a + count - 1) / SEG); seg++) {
          if (!live.present[seg]) { missing = seg; break; }
        }
      }
      if (missing >= 0) {
        if (missing > live.peakSeg && missing < live.nsegs) live.peakSeg = missing;
        live.waiters[missing]++;
        live.parked++;
        result = `R park ${missing}`;
      } else {
        const buffer = Buffer.alloc(Math.max(b, 1));
        const n = await live.read(a, buffer, b);
        let sum = 0;
        for (let i = 0; i < n; i += 4099) sum = (Math.imul(sum, 31) + buffer[i]) >>> 0;
        const ok = n <= 0 || buffer.subarray(0, n).equals(pattern(n, a));
        result = `R ${n} ${sum.toString(16).padStart(8, '0')} ${ok ? 'ok' : 'CORRUPT'}`;
      }
    } else if (op === 'U') {
      if (live.active) live.unpark(a);
      result = 'U';
    } else if (op === 'F') {
      result = `F ${live.finish()}`;
    } else if (op === 'A') {
      live.abort();
      result = 'A';
    } else {
      live.destroy();
      result = 'K';
    }
    lines.push(live.active
      ? `${result} | present=${bits(live.present, live.nsegs)} acked=${bits(live.ackedEver, live.nsegs)} slots=${[...live.slotSeg].join(',')}` +
        ` run_hi=${live.runHi} peak=${live.peakSeg} served=${live.served} resident=${live.residentBytes} received=${live.ackedBytes}` +
        ` resume=${live.resumeOffset()} waiters=${live.waiterCount()} window=${live.demandWindow()} complete=${live.uploadComplete ? 1 : 0} aborted=${live.aborted ? 1 : 0}`
      : `${result} | inactive aborted=${live.aborted ? 1 : 0}`);
  }
  return lines;
}

test('the segment cache is operation-for-operation identical to upstream ws_stream.c', async (t) => {
  const oracle = buildLiveOracle();
  if (oracle.skip) return t.skip(oracle.skip);
  const runs = [
    { seed: 1, total: 9 * MiB + 321, slots: 4, operations: 400, fills: true },
    { seed: 2, total: 9 * MiB + 321, slots: 4, operations: 400, fills: true },
    { seed: 3, total: 24 * MiB, slots: 6, operations: 500, fills: true },
    { seed: 4, total: 40 * MiB + 99, slots: 8, operations: 600, fills: true },
    { seed: 5, total: 40 * MiB + 99, slots: 16, operations: 600, fills: true },
    { seed: 6, total: 3 * MiB + 5, slots: 64, operations: 200 },
    { seed: 7, total: 70000, slots: 4, operations: 100 },
    { seed: 8, total: 90 * MiB, slots: 64, operations: 700 },
  ];
  let compared = 0;
  for (const config of runs) {
    const script = cacheScript(config.seed, config);
    const expected = runLiveOracle(oracle.bin, script);
    const actual = await replayCache(script);
    assert.equal(actual.length, expected.length, `seed ${config.seed}: ${script.length} operations`);
    for (let i = 0; i < expected.length; i++) {
      if (actual[i] !== expected[i]) {
        assert.fail(`seed ${config.seed}, operation ${i} "${script[i]}" (after "${script.slice(Math.max(0, i - 3), i).join('", "')}")\n  upstream: ${expected[i]}\n  port:     ${actual[i]}`);
      }
    }
    compared += expected.length;
    if (config.fills) assert.ok(expected.some((line) => line.startsWith('W -2')), `seed ${config.seed} should hit a full cache at least once`);
    if (config.fills) assert.ok(expected.some((line) => line.startsWith('R park')) && expected.some((line) => / ok \|/.test(line)), `seed ${config.seed} should park and read`);
    assert.ok(!expected.some((line) => line.includes('CORRUPT')));
  }
  t.diagnostic(`${compared} operations matched upstream`);
  return undefined;
});

test('transcripts match the upstream C console (opt-in: PKG_SHELF_UPSTREAM_DIFF=1)', { skip: !process.env.PKG_SHELF_UPSTREAM_DIFF && 'set PKG_SHELF_UPSTREAM_DIFF=1 (compiles upstream once, about a minute in total)' }, async (t) => {
  // Queue, upload socket, sessions, eligibility and whole installs, run against the real
  // upstream sources and against the mock; see tools/lib/upstream-diff.mjs.
  const { runUpstreamDiff } = await import('../tools/lib/upstream-diff.mjs');
  const result = await runUpstreamDiff();
  if (result.skip) return t.skip(result.skip);
  for (const scenario of result.scenarios) {
    assert.deepEqual(scenario.differences, [], `${scenario.name} differs from upstream`);
    t.diagnostic(`${scenario.name}: ${scenario.lines.length} lines identical`);
  }
  return undefined;
});

// ───────────────────────── REST surface ─────────────────────────

test('REST shapes match a real PKG Manager 1.5.1 console', async (t) => {
  const mock = await fast(t);

  const version = await call(mock, '/api/version');
  assert.equal(version.status, 200);
  assert.equal(version.text, '1.5.1');
  assert.match(version.headers.get('content-type'), /^text\/plain/);
  assert.equal(version.headers.get('access-control-allow-origin'), '*');

  const storage = await call(mock, '/api/storage');
  assert.equal(storage.text, '{"free":481276526592,"total":1995416338432,"used":1514139811840,"path":"/data","label":"Internal",' +
    '"internal":{"free":481276526592,"total":1995416338432,"used":1514139811840,"path":"/data","label":"Internal"},' +
    '"nvme":{"available":false,"free":0,"total":0,"used":0,"path":"/mnt/ext1","label":"M.2 NVMe"},' +
    '"usb":{"available":false,"free":0,"total":0,"used":0,"path":"/mnt/ext0","label":"USB"}}');

  assert.equal((await call(mock, '/api/queue')).text, '{"active_id":0,"jobs":[]}');
  // A console that has not served a session yet reports aborted:false; after one it reads aborted:true.
  assert.equal((await call(mock, '/api/upload/status')).text,
    '{"active":false,"aborted":false,"session_id":"","filename":"","total":0,"received":0,"served":0,"complete":false,"header_ready":false,"slots_used":0,"slots":0}');

  for (const route of ['/api/poll', '/api/status']) {
    const poll = await call(mock, route);
    assert.deepEqual(Object.keys(poll.json), ['is_installing', 'pkg_path', 'title_id', 'title_name', 'content_id', 'pkg_kind', 'status',
      'downloaded_bytes', 'total_bytes', 'progress', 'error_code', 'completed', 'failed', 'is_multipart', 'current_part', 'total_parts',
      'waiting_for_disc', 'is_direct_storage', 'prompt_message']);
    assert.equal(poll.json.status, 'idle');
    assert.match(poll.text, /"progress":0\.00,/);
  }

  const preflight = await fetch(`${mock.url}/api/queue`, { method: 'OPTIONS' });
  assert.equal(preflight.status, 200);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Range');

  const missing = await call(mock, '/api/nope');
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.json, { error: 'Not found' });
  assert.equal((await call(mock, '/api/upload/nope', {})).status, 404);

  const badQueue = await call(mock, '/api/queue/nope', {});
  assert.equal(badQueue.status, 400);
  assert.deepEqual(badQueue.json, { success: false, error: 'Invalid queue request or job is no longer available' });
  assert.equal((await call(mock, '/api/queue/heartbeat', {})).status, 400, 'heartbeat without an owner');
  assert.equal((await call(mock, '/api/queue/heartbeat', { owner: 'nobody' })).status, 200);
  assert.equal((await call(mock, '/api/queue/cancel', { id: 99 })).status, 400);

  const tooLarge = await call(mock, '/api/upload/check', 'x'.repeat(70000));
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(tooLarge.json, { error: 'Payload Too Large' });
});

test('storage option and the mock control plane', async (t) => {
  const mock = await fast(t, {
    name: 'PS5 Pro', storage: { internal: { free: 10 * MiB, total: 100 * MiB }, nvme: { free: 500 * MiB, total: 1000 * MiB } },
    installed: { PPSA10001: 'v01.000.000' },
  });
  const storage = (await call(mock, '/api/storage')).json;
  assert.deepEqual(storage.internal, { free: 10 * MiB, total: 100 * MiB, used: 90 * MiB, path: '/data', label: 'Internal' });
  assert.equal(storage.nvme.available, true);
  assert.equal(storage.nvme.free, 500 * MiB);
  assert.equal(storage.usb.available, false);

  const state = (await call(mock, '/__mock/state')).json;
  assert.equal(state.name, 'PS5 Pro');
  assert.deepEqual(state.installed, { PPSA10001: 'v1.00' });
  assert.deepEqual(state.queue, { active_id: 0, jobs: [] });

  const controlled = await call(mock, '/__mock/control', { speed: 1234, pause: true, failNext: 'boom', installed: { CUSA20001: 'v01.07' }, installedDlc: ['X'] });
  assert.equal(controlled.status, 200);
  assert.equal(controlled.json.state.paused, true);
  assert.equal(controlled.json.state.speed, 1234);
  assert.deepEqual(controlled.json.state.fail_next, { message: 'boom', at: 'finalize' });
  assert.deepEqual(mock.state.installed, { CUSA20001: 'v01.07' });
  assert.deepEqual(mock.state.installedDlc, ['X']);
  await call(mock, '/__mock/control', { resume: true, failNext: null });
  assert.equal(mock.state.paused, false);
  assert.equal((await call(mock, '/__mock/state')).json.fail_next, null);
  assert.equal((await call(mock, '/__mock/control', 'not json')).status, 400);
});

test('version normalisation and comparison follow app_info.c', () => {
  assert.equal(normalizeVersion('01.000.000'), 'v1.00');
  assert.equal(normalizeVersion('v01.040.000'), 'v1.40');
  assert.equal(normalizeVersion('01.105.000'), 'v1.105');
  assert.equal(normalizeVersion('01.000.005'), 'v1.05');
  assert.equal(normalizeVersion('01.02.03'), 'v1.2.3');
  assert.equal(normalizeVersion('01.07'), 'v01.07');
  assert.equal(normalizeVersion('1.07'), 'v1.07');
  assert.equal(normalizeVersion('3'), 'v3.00');
  assert.equal(normalizeVersion('v'), 'v1.00');
  assert.equal(normalizeVersion(''), '');
  assert.equal(compareVersions('v1.00', '01.000.000'), 0);
  assert.equal(compareVersions('v1.40', 'v01.040.000'), 0);
  assert.ok(compareVersions('v1.00', '01.040.000') < 0);
  assert.ok(compareVersions('v01.07', '01.06') > 0);
  assert.ok(compareVersions('2', '01.999.999') > 0);
});

// ───────────────────────── installs ─────────────────────────

test('happy path: the installed stream hashes to the uploaded file', async (t) => {
  const mock = await fast(t, { verify: true });
  const uploader = uploaderFor(t, mock);
  const file = randomFile(9 * MiB + 4321);

  const before = await call(mock, '/api/upload/check', { title_id: file.titleId, pkg_type: 'base', content_id: file.contentId, app_version: file.version });
  assert.deepEqual(before.json, { can_install: true, install_disabled_reason: '', is_installed: false, installed_version: '' });

  const result = await uploader.install(file);
  assert.equal(result.outcome, 'complete', result.error);
  assert.equal(result.job.state, 'completed');
  assert.equal(result.job.downloaded_bytes, file.size);
  assert.equal(result.job.progress, 100);
  assert.equal(result.job.prompt, 'Neon Drift: Afterburn is ready to play!');
  assert.equal(result.job.source_id, uploader.owner.slice(0, 16));
  assert.equal(result.job.path, '');
  assert.equal(result.stats.acked, 10, 'every segment acknowledged exactly once');

  assert.equal(mock.state.installs.length, 1);
  const install = mock.state.installs[0];
  assert.equal(install.jobId, result.id);
  assert.equal(install.title_id, 'PPSA10001');
  assert.equal(install.kind, 'base');
  assert.equal(install.bytesRead, file.size);
  assert.ok(install.bytesServed > file.size, 'header re-reads are served on top of the file');
  assert.equal(install.sha256, file.sha256);
  assert.ok(install.completedAt >= install.startedAt);
  assert.deepEqual(mock.state.installed, { PPSA10001: 'v1.00' });

  // The console tears the session down once the package is playable.
  const status = (await call(mock, '/api/upload/status')).json;
  assert.equal(status.active, false);
  assert.equal(status.aborted, true);
  const poll = (await call(mock, '/api/poll')).json;
  assert.equal(poll.status, 'playable');
  assert.equal(poll.completed, true);
  assert.equal(poll.pkg_path, `live:${result.sessionId}`);
  assert.equal((await call(mock, '/api/queue')).text.includes('"progress":100.0,'), true);

  // Installing changed what the console answers for the same package.
  const again = await call(mock, '/api/upload/check', { title_id: file.titleId, pkg_type: 'base', content_id: file.contentId, app_version: file.version });
  assert.deepEqual(again.json, { can_install: false, install_disabled_reason: 'Installed version is same or newer', is_installed: true, installed_version: 'v1.00' });
  const freeNow = (await call(mock, '/api/storage')).json.free;
  assert.equal(freeNow, 481276526592 - file.size, 'installed data takes space');
});

test('slots: 4 forces eviction and seeks, and the stream still verifies', async (t) => {
  const mock = await fast(t, { verify: true, slots: 4 });
  const uploader = uploaderFor(t, mock);
  const file = randomFile(14 * MiB + 777);
  const result = await uploader.install(file);
  assert.equal(result.outcome, 'complete', result.error);
  assert.equal(mock.state.installs[0].sha256, file.sha256);
  assert.equal(result.stats.seeks, mock.state.stats.seeks);
  assert.ok(mock.state.stats.seeks >= 13, `seeks: ${mock.state.stats.seeks}`);
  assert.ok(mock.state.stats.evictions >= 10, `evictions: ${mock.state.stats.evictions}`);
});

test('two parallel readers, a far probe and a throttled pull still verify', async (t) => {
  const mock = await fast(t, { verify: true, readers: 2, tailProbe: true, speed: 96 * MiB });
  const uploader = uploaderFor(t, mock);
  const file = randomFile(40 * MiB + 99);
  const seeks = [];
  mock.events.on('seek', (seg) => seeks.push(seg));
  const result = await uploader.install(file);
  assert.equal(result.outcome, 'complete', result.error);
  assert.equal(mock.state.installs[0].sha256, file.sha256);
  assert.equal(mock.state.installs[0].bytesRead, file.size);
  assert.equal(seeks[0], 24, 'the far probe asks for a segment near the end before the bulk starts');
  assert.ok(seeks.some((seg, i) => i > 0 && seg < seeks[i - 1]), 'seeks are not monotonic');
});

test('the console sees PS4 headers in segment 0 but not PS5 metadata at the end of the file', async (t) => {
  const { buildPkg } = await import('../tools/make-fixtures.mjs');
  const mock = await fast(t, { verify: true });
  const uploader = uploaderFor(t, mock);
  const ps4 = await buildPkg({ path: path.join(tmp, 'ps4.pkg'), titleId: 'CUSA20002', title: 'Paper Kingdoms', kind: 'base', version: '01.00', size: 3 * MiB + 5, fill: 'random' });
  const ps5 = await buildPkg({ path: path.join(tmp, 'ps5.pkg'), titleId: 'PPSA10004', title: 'Starfall Cartographer', kind: 'base', version: '01.000.000', size: 3 * MiB + 9, fill: 'random' });

  // No title in /api/upload/init: the console falls back to what it can parse.
  const first = await uploader.install({ ...ps4, title: '' });
  assert.equal(first.outcome, 'complete', first.error);
  assert.equal(first.job.prompt, 'Paper Kingdoms is ready to play!');
  const second = await uploader.install({ ...ps5, title: '' });
  assert.equal(second.outcome, 'complete', second.error);
  assert.equal(second.job.prompt, 'Package is ready to play!', 'the CNT of a PS5 package lies beyond the cached megabyte');

  const [a, b] = mock.state.installs;
  assert.deepEqual(a.parsed, { title_id: 'CUSA20002', title_name: 'Paper Kingdoms', content_id: ps4.contentId, app_version: 'v01.00', pkg_type: 'base' });
  assert.equal(a.sha256, ps4.sha256);
  assert.equal(b.parsed, null);
  assert.equal(b.sha256, ps5.sha256);
  assert.deepEqual(mock.state.installed, { CUSA20002: 'v01.00', PPSA10004: 'v1.00' });
});

test('base, update and DLC in one batch install in order and update the console', async (t) => {
  const mock = await fast(t);
  const uploader = uploaderFor(t, mock);
  const base = randomFile(2 * MiB + 1, { fileKey: 'base' });
  const update = randomFile(2 * MiB + 2, { kind: 'update', version: 'v01.040.000', fileKey: 'update' });
  const dlc = randomFile(MiB + 3, { kind: 'dlc', contentId: 'UP9000-PPSA10001_00-MIDNIGHTCIRCUIT0', title: 'Midnight Circuit Pack', fileKey: 'dlc' });
  const ids = await uploader.enqueue([base, update, dlc]);
  assert.deepEqual(ids, [1, 2, 3]);
  // Same owner + same file key while pending: the existing job is returned.
  assert.deepEqual(await uploader.enqueue([update]), [2]);
  for (const [i, file] of [base, update, dlc].entries()) {
    const result = await uploader.upload(ids[i], file);
    assert.equal(result.outcome, 'complete', `${file.kind}: ${result.error}`);
  }
  assert.deepEqual(mock.state.installed, { PPSA10001: 'v1.40' });
  assert.deepEqual(mock.state.installedDlc, ['UP9000-PPSA10001_00-MIDNIGHTCIRCUIT0']);
  assert.deepEqual(mock.state.installs.map((entry) => entry.kind), ['base', 'update', 'dlc']);
  const jobs = (await uploader.getQueue()).jobs;
  assert.deepEqual(jobs.map((entry) => [entry.id, entry.order, entry.run_id, entry.state]), [[1, 1, 1, 'completed'], [2, 2, 1, 'completed'], [3, 3, 1, 'completed']]);

  // A later batch starts a new run. Clearing drops finished history, except a
  // completed base that a pending add-on of the same title still depends on.
  const [next] = await uploader.enqueue([randomFile(MiB + 3, { kind: 'dlc', contentId: 'UP9000-PPSA10001_00-CHROMELEGENDS000', fileKey: 'dlc2' })]);
  assert.equal((await mock.waitForJob(next, 'preparing', 3000)).run_id, 2);
  await uploader.clearFinished();
  assert.deepEqual((await uploader.getQueue()).jobs.map((entry) => [entry.id, entry.state]), [[1, 'completed'], [4, 'preparing']]);
  await uploader.cancelJob(next);
  await mock.waitForJob(next, 'canceled', 3000);
  await uploader.clearFinished();
  assert.deepEqual((await uploader.getQueue()).jobs, []);
  // Freed slots are reused from the front: listings are in slot order, not id order.
  const refill = await call(mock, '/api/queue', { jobs: [job({ file_key: 'x', kind: 'dlc', content_id: 'UP9000-PPSA10001_00-AAAAAAAAAAAAAAAA' }), job({ file_key: 'y', title_id: 'PPSA10002' })] });
  assert.deepEqual(refill.json.ids, [5, 6]);
});

// ───────────────────────── eligibility ─────────────────────────

test('eligibility answers use the console strings', async (t) => {
  const dlcId = 'UP9000-PPSA10001_00-MIDNIGHTCIRCUIT0';
  const mock = await fast(t, { installed: { PPSA10001: 'v01.000.000', PPSA10009: '' }, installedDlc: [dlcId], leftovers: ['PPSA10007'], partial: ['PPSA10008'] });
  const check = async (details) => (await call(mock, '/api/upload/check', { content_id: '', app_version: '', ...details })).json;

  assert.deepEqual(await check({ title_id: 'PPSA10002', pkg_type: 'update', app_version: 'v01.012.000' }),
    { can_install: false, install_disabled_reason: 'Base package is not installed', is_installed: false, installed_version: '' });
  assert.deepEqual(await check({ title_id: 'PPSA10002', pkg_type: 'dlc', content_id: 'UP9000-PPSA10002_00-XXXXXXXXXXXXXXXX' }),
    { can_install: false, install_disabled_reason: 'Base package is not installed', is_installed: false, installed_version: '' });
  assert.deepEqual(await check({ title_id: 'PPSA10001', pkg_type: 'base', app_version: '01.000.000' }),
    { can_install: false, install_disabled_reason: 'Installed version is same or newer', is_installed: true, installed_version: 'v1.00' });
  assert.deepEqual(await check({ title_id: 'PPSA10001', pkg_type: 'update', app_version: 'v1.00' }),
    { can_install: false, install_disabled_reason: 'Installed version is same or newer', is_installed: true, installed_version: 'v1.00' });
  assert.deepEqual(await check({ title_id: 'PPSA10001', pkg_type: 'update', app_version: '01.040.000' }),
    { can_install: true, install_disabled_reason: '', is_installed: true, installed_version: 'v1.00' });
  assert.deepEqual(await check({ title_id: 'PPSA10001', pkg_type: 'base', app_version: '02.000.000' }),
    { can_install: true, install_disabled_reason: '', is_installed: true, installed_version: 'v1.00' }, 'a newer base may replace an older one');
  assert.deepEqual(await check({ title_id: 'PPSA10001', pkg_type: 'base' }),
    { can_install: false, install_disabled_reason: 'Application is already installed', is_installed: true, installed_version: 'v1.00' });
  assert.deepEqual(await check({ title_id: 'PPSA10001', pkg_type: 'dlc', content_id: dlcId }),
    { can_install: false, install_disabled_reason: 'DLC is already installed', is_installed: true, installed_version: 'v1.00' });
  assert.equal((await check({ title_id: 'PPSA10001', pkg_type: 'dlc', content_id: 'UP9000-PPSA10001_00-CHROMELEGENDS000' })).can_install, true);
  assert.equal((await check({ title_id: 'PPSA10009', pkg_type: 'update', app_version: 'v9.99' })).installed_version, 'v1.00', 'unknown installed version reads v1.00');
  assert.equal((await check({ title_id: 'PPSA10007', pkg_type: 'base' })).install_disabled_reason, 'Leftovers detected on console. Clean up leftovers before installing.');
  assert.equal((await check({ title_id: 'PPSA10008', pkg_type: 'update' })).install_disabled_reason, 'Base package installation was aborted. Reinstall base package first.');

  // The console wants all four keys, even when empty, and a valid kind.
  for (const body of [
    { title_id: 'PPSA10001', pkg_type: 'base', app_version: 'v1.00' },
    { title_id: 'PPSA10001', pkg_type: 'base', content_id: '' },
    { title_id: '', pkg_type: 'base', content_id: '', app_version: '' },
    { title_id: 'PPSA10001', pkg_type: 'patch', content_id: '', app_version: '' },
    { title_id: 'PPSA10001', pkg_type: 'dlc', content_id: '', app_version: '' },
  ]) {
    const refused = await call(mock, '/api/upload/check', body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.deepEqual(refused.json, { error: 'Invalid package metadata' });
  }
  assert.equal((await call(mock, '/api/upload/check', '')).status, 400);
});

test('ineligible uploader-owned jobs are aborted with the reason; they never reach "preparing"', async (t) => {
  const dlcId = 'UP9000-PPSA10001_00-MIDNIGHTCIRCUIT0';
  const mock = await fast(t, { installed: { PPSA10001: 'v01.000.000' }, installedDlc: [dlcId] });
  const added = await call(mock, '/api/queue', { jobs: [
    job({ title_id: 'PPSA10002', kind: 'update', version: 'v01.012.000' }),
    job({ title_id: 'PPSA10001', kind: 'base', version: '01.000.000' }),
    job({ title_id: 'PPSA10001', kind: 'dlc', content_id: dlcId }),
    job({ title_id: 'PPSA10001', kind: 'update', version: '00.900.000' }),
  ] });
  assert.deepEqual(added.json, { success: true, ids: [1, 2, 3, 4] });
  const errors = [];
  for (const id of added.json.ids) errors.push((await mock.waitForJob(id, 'aborted', 3000)).error);
  assert.deepEqual(errors, [
    'Base is not installed or queued before this package',
    'Installed version is same or newer',
    'DLC is already installed',
    'Installed version is same or newer',
  ]);
  assert.equal((await call(mock, '/api/queue')).json.active_id, 0);
  assert.equal((await call(mock, '/api/queue/retry', { id: 1 })).status, 400, 'aborted jobs cannot be retried');
  assert.equal(mock.state.installs.length, 0);

  // Jobs that name a package on the console's own drives fail: the mock has none.
  const local = await call(mock, '/api/queue', { jobs: [{ path: '/mnt/usb0/game.pkg' }] });
  assert.equal((await mock.waitForJob(local.json.ids[0], 'failed', 3000)).error, 'Package source unavailable or unreadable. Reconnect the drive/share and retry.');
});

// ───────────────────────── queue admission ─────────────────────────

test('queue admission is atomic and validates like the console', async (t) => {
  const mock = await fast(t, { preparingTimeoutMs: 60000 });
  const invalid = { success: false, error: 'Invalid queue request or job is no longer available' };
  const rejects = [
    {},
    { jobs: [] },
    { jobs: true },
    { jobs: ['x'] },
    { jobs: [job(), job({ kind: 'patch' })] },
    { jobs: [job({ kind: 'dlc', content_id: '' })] },
    { jobs: [job({ title_id: '' })] },
    { jobs: [job({ file_key: '' })] },
    { jobs: [job({ total_bytes: 0 })] },
    { jobs: [job({ total_bytes: '3145728' })] },
    { jobs: [job({ total_bytes: 1.5 })] },
    { jobs: [job({ total_bytes: 256 * 1024 * MiB + 1 })] },
    { jobs: [job({ title_name: 'ル'.repeat(86) })] },
    { jobs: [job({ owner: 'b'.repeat(65) })] },
    { jobs: [{ path: 'live:deadbeef' }] },
    { jobs: Array.from({ length: 257 }, () => job()) },
  ];
  for (const body of rejects) {
    const refused = await call(mock, '/api/queue', body);
    assert.equal(refused.status, 400, JSON.stringify(body).slice(0, 120));
    assert.deepEqual(refused.json, invalid);
  }
  assert.equal((await call(mock, '/api/queue', '{"jobs":[')).status, 400);
  assert.equal((await call(mock, '/api/queue')).text, '{"active_id":0,"jobs":[]}', 'nothing was admitted');

  // 255-byte titles are fine; the queue holds 256 jobs.
  const full = await call(mock, '/api/queue', { jobs: [job({ title_name: 'ル'.repeat(85) }), ...Array.from({ length: 255 }, (_, i) => job({ title_id: `PPSA2${String(i).padStart(4, '0')}` }))] });
  assert.equal(full.status, 200, full.text);
  assert.equal(full.json.ids.length, 256);
  const overflow = await call(mock, '/api/queue', { jobs: [job()] });
  assert.equal(overflow.status, 400);
  assert.deepEqual(overflow.json, { success: false, error: 'Queue is full. Clear finished entries first.' });

  await call(mock, '/api/queue/disconnect', { owner: OWNER });
  await until(async () => (await call(mock, '/api/queue')).json.jobs.every((entry) => entry.state === 'canceled'), 5000, 'every job canceled');
  await call(mock, '/api/queue/clear', {});
  assert.equal((await call(mock, '/api/queue')).text, '{"active_id":0,"jobs":[]}');
});

test('dependents block when their base goes away and requeue behind a retried base', async (t) => {
  const mock = await fast(t, { preparingTimeoutMs: 60000 });
  const added = await call(mock, '/api/queue', { jobs: [job({ file_key: 'base' }), job({ file_key: 'update', kind: 'update', version: 'v1.40' })] });
  const [baseId, updateId] = added.json.ids;
  await mock.waitForJob(baseId, 'preparing', 3000);
  assert.equal((await call(mock, '/api/queue/cancel', { id: baseId })).status, 200);
  assert.equal((await mock.waitForJob(baseId, 'canceled', 3000)).error, 'Canceled');
  const blocked = await mock.waitForJob(updateId, 'blocked', 3000);
  assert.equal(blocked.error, 'Base is not installed or queued before this package');

  assert.equal((await call(mock, '/api/queue/retry', { id: baseId })).status, 200);
  const jobs = (await call(mock, '/api/queue')).json.jobs;
  const base = jobs.find((entry) => entry.id === baseId);
  const update = jobs.find((entry) => entry.id === updateId);
  assert.equal(update.state, 'queued');
  assert.equal(update.error, '');
  assert.ok(base.order < update.order && base.order > 2, `orders ${base.order} ${update.order}`);
  await mock.waitForJob(baseId, 'preparing', 3000);
});

// ───────────────────────── upload session rules ─────────────────────────

test('upload sessions belong to the selected job, its owner and its exact size', async (t) => {
  const mock = await fast(t, { preparingTimeoutMs: 60000 });
  const shortOwner = 'short-owner-token';
  const added = await call(mock, '/api/queue', { jobs: [job({ owner: shortOwner, file_key: 'first' }), job({ file_key: 'second' })] });
  const [firstId, secondId] = added.json.ids;
  await mock.waitForJob(firstId, 'preparing', 3000);
  const cannot = { success: false, error: 'Cannot start upload session' };

  assert.deepEqual((await call(mock, '/api/upload/init', { filename: '', total: 3 * MiB, owner: OWNER, queue_id: secondId })).json,
    { success: false, error: 'filename and total required' });
  assert.deepEqual((await call(mock, '/api/upload/init', { filename: 'a.pkg', owner: OWNER, queue_id: secondId })).json,
    { success: false, error: 'filename and total required' });
  // Not this job's turn yet.
  const early = await call(mock, '/api/upload/init', { filename: 'a.pkg', total: 3 * MiB, owner: OWNER, queue_id: secondId });
  assert.equal(early.status, 400);
  assert.deepEqual(early.json, cannot);
  // Owner tokens shorter than 32 characters can queue but can never open a session.
  assert.deepEqual((await call(mock, '/api/upload/init', { filename: 'a.pkg', total: 3 * MiB, owner: shortOwner, queue_id: firstId })).json, cannot);
  await call(mock, '/api/queue/cancel', { id: firstId });

  await mock.waitForJob(secondId, 'preparing', 3000);
  assert.deepEqual((await call(mock, '/api/upload/init', { filename: 'a.pkg', total: 3 * MiB - 1, owner: OWNER, queue_id: secondId })).json, cannot, 'size differs from the queued job');
  assert.deepEqual((await call(mock, '/api/upload/init', { filename: 'a.pkg', total: 3 * MiB, owner: 'c'.repeat(64), queue_id: secondId })).json, cannot, 'another owner');
  assert.deepEqual((await call(mock, '/api/upload/init', { filename: '..', total: 3 * MiB, owner: OWNER, queue_id: secondId })).json, cannot);

  const opened = await call(mock, '/api/upload/init', { filename: 'a.pkg', total: 3 * MiB, owner: OWNER, queue_id: secondId });
  assert.equal(opened.status, 200);
  assert.match(opened.json.session_id, /^[0-9a-f]{16}$/);
  assert.deepEqual(opened.json, { success: true, session_id: opened.json.session_id, offset: 0, ws_port: mock.wsPort });
  const status = (await call(mock, '/api/upload/status')).json;
  assert.deepEqual(status, { active: true, aborted: false, session_id: opened.json.session_id, filename: 'a.pkg', total: 3 * MiB, received: 0, served: 0,
    complete: false, header_ready: false, resident: 0, slots_used: 0, slots: 7 });

  const twice = await call(mock, '/api/upload/init', { filename: 'a.pkg', total: 3 * MiB, owner: OWNER, queue_id: secondId, session_id: opened.json.session_id });
  assert.equal(twice.status, 409);
  assert.deepEqual(twice.json, { success: false, error: 'Another upload is active' });

  // Icons: PNG only, owner and session must match.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  const iconHeaders = { 'Content-Type': 'image/png', 'X-Direct-Owner': OWNER, 'X-Direct-Session': opened.json.session_id };
  assert.deepEqual((await call(mock, '/api/upload/icon', png, iconHeaders)).json, { success: true });
  assert.equal((await call(mock, '/api/upload/icon', Buffer.from('GIF89a..........'), iconHeaders)).status, 400);
  assert.equal((await call(mock, '/api/upload/icon', png, { ...iconHeaders, 'X-Direct-Owner': 'c'.repeat(64) })).status, 400);

  // Attach needs the owner, the selected job and this session.
  const badAttach = await call(mock, '/api/queue/attach', { id: secondId, owner: OWNER, path: 'live:0000000000000000' });
  assert.equal(badAttach.status, 400);
  assert.equal((await call(mock, '/api/upload/finish', {})).json.error, 'Upload incomplete');

  const foreign = await call(mock, '/api/upload/cancel', { owner: 'c'.repeat(64), session_id: opened.json.session_id });
  assert.equal(foreign.status, 409);
  assert.deepEqual(foreign.json, { success: false, error: 'Session belongs to another window' });
  assert.deepEqual((await call(mock, '/api/upload/cancel', { owner: OWNER, session_id: opened.json.session_id })).json, { success: true });
  assert.equal((await call(mock, '/api/upload/status')).json.active, false);
  // The job is still selected: a fresh session may be opened for it.
  assert.equal((await call(mock, '/api/upload/init', { filename: 'a.pkg', total: 3 * MiB, owner: OWNER, queue_id: secondId })).status, 200);
});

test('WebSocket protocol: authorisation, segment validation and replies', async (t) => {
  const mock = await fast(t, { preparingTimeoutMs: 60000 });
  const total = 2 * MiB + 1000;
  const session = await openSession(mock, { total_bytes: total });

  const bad = await RawWs.connect(session.wsPort, { requestPath: '/elsewhere' });
  assert.match(bad.statusLine, /^HTTP\/1\.1 400 Bad Request/);

  const ws = await RawWs.connect(session.wsPort);
  ws.send({ op: 'seg', seg: 0 });
  assert.deepEqual(await ws.next(), { op: 'error', error: 'Unauthorized' });
  ws.send({ op: 'ping' });
  assert.deepEqual(await ws.next(), { op: 'error', error: 'unknown op' }, 'ping is only answered once authorised');
  ws.send('{"hello":1}');
  assert.deepEqual(await ws.next(), { op: 'error', error: 'missing op' });
  ws.send({ op: 'init', filename: session.filename });
  assert.deepEqual(await ws.next(), { op: 'error', error: 'init needs filename+total' });
  ws.send({ op: 'init', filename: session.filename, total, owner: 'c'.repeat(64), session_id: session.sid });
  assert.deepEqual(await ws.next(), { op: 'error', error: 'Another upload is active' });
  ws.send({ op: 'init', filename: session.filename, total });
  assert.deepEqual(await ws.next(), { op: 'error', error: 'Another upload is active' }, 'owner and session id are required');
  ws.send({ op: 'init', filename: 'other.pkg', total, owner: OWNER, session_id: session.sid });
  assert.deepEqual(await ws.next(), { op: 'error', error: 'File does not match session' });
  ws.send({ op: 'init', filename: session.filename, total: total + 1, owner: OWNER, session_id: session.sid });
  assert.deepEqual(await ws.next(), { op: 'error', error: 'File does not match session' });

  ws.send({ op: 'init', filename: session.filename, total, owner: OWNER, session_id: session.sid });
  assert.deepEqual(await ws.next(), { op: 'ready', session_id: session.sid, offset: 0, demand_window: 1, upload_window: 2 });
  ws.send({ op: 'ping' });
  assert.deepEqual(await ws.next(), { op: 'pong' });
  ws.sendFrame(9, 'are you there');
  const pong = await ws.nextFrame();
  assert.equal(pong.opcode, 10);
  assert.equal(pong.payload.toString(), 'are you there');

  const second = await RawWs.connect(session.wsPort);
  second.send({ op: 'init', filename: session.filename, total, owner: OWNER, session_id: session.sid });
  assert.deepEqual(await second.next(), { op: 'error', error: 'Uploader already connected' });
  second.destroy();

  // Segments: exactly 1 MiB, or the remainder for the last one.
  ws.send({ op: 'seg', seg: 1 });
  ws.sendBinary(crypto.randomBytes(MiB - 1));
  assert.deepEqual(await ws.next(), { op: 'error', error: 'bad segment' });
  ws.send({ op: 'seg', seg: 2 });
  ws.sendBinary(crypto.randomBytes(MiB));
  assert.deepEqual(await ws.next(), { op: 'error', error: 'bad segment' }, 'the last segment is short');
  ws.send({ op: 'seg', seg: 3 });
  ws.sendBinary(crypto.randomBytes(1000));
  assert.deepEqual(await ws.next(), { op: 'error', error: 'bad segment' }, 'beyond the end of the file');

  ws.send({ op: 'seg', seg: 2 });
  ws.sendBinary(crypto.randomBytes(1000));
  const tail = await ws.next();
  assert.equal(tail.op, 'ack');
  assert.equal(tail.seg, 2);
  assert.equal(tail.rx_bytes, 1000);
  assert.ok(tail.rx_us >= 1);
  ws.send('{"op": "seg", "seg": 0}');
  ws.sendBinary(crypto.randomBytes(MiB), 9); // fragmented across continuation frames
  assert.equal((await ws.next()).seg, 0);

  ws.send({ op: 'status' });
  const status = await ws.next();
  assert.equal(status.received, MiB + 1000);
  assert.equal(status.header_ready, true);
  ws.send({ op: 'finish' });
  assert.deepEqual(await ws.next(), { op: 'error', error: 'incomplete', received: MiB + 1000, total });
  ws.send({ op: 'seg', seg: 1 });
  ws.sendBinary(crypto.randomBytes(MiB));
  assert.equal((await ws.next()).op, 'ack');
  ws.send({ op: 'seg', seg: 1 });
  ws.sendBinary(crypto.randomBytes(MiB));
  assert.equal((await ws.next()).op, 'ack', 'resending a stored segment is fine');
  assert.equal(mock.state.stats.duplicate_segments, 1);
  assert.equal(mock.state.stats.bad_segments, 3);

  // A binary message without its "seg" header is a protocol error: the socket closes,
  // and because this was the authorised uploader its session is dropped with it.
  ws.sendBinary(crypto.randomBytes(16));
  await ws.closed;
  await until(async () => !(await call(mock, '/api/upload/status')).json.active, 3000, 'session torn down');
  assert.equal(mock.state.queue[0].state, 'preparing', 'the job itself is still selected');
});

test('WebSocket framing limits and close handling', async (t) => {
  const mock = await fast(t, { preparingTimeoutMs: 60000 });
  const session = await openSession(mock);

  const oversizedText = await RawWs.connect(session.wsPort);
  oversizedText.send(`{"op":"status","pad":"${'x'.repeat(17000)}"}`);
  await oversizedText.closed;

  const reserved = await RawWs.connect(session.wsPort);
  reserved.socket.write(Buffer.from([0xc1, 0x80, 0, 0, 0, 0])); // RSV1 set
  await reserved.closed;

  const stray = await RawWs.connect(session.wsPort);
  stray.sendFrame(0, 'continuation of nothing');
  await stray.closed;

  const polite = await RawWs.connect(session.wsPort);
  polite.sendFrame(1, '{"op":"sta', { fin: false });
  polite.sendFrame(9, 'mid-message ping');
  assert.equal((await polite.nextFrame()).opcode, 10, 'control frames may interleave a fragmented message');
  polite.sendFrame(0, 'tus"}', { mask: false });
  assert.equal((await polite.next()).session_id, session.sid);
  polite.sendFrame(8, Buffer.from([0x03, 0xe8]));
  const close = await polite.nextFrame();
  assert.equal(close.opcode, 8);
  assert.deepEqual([...close.payload], [0x03, 0xe8]);
  await polite.closed;

  // None of these sockets was the authorised uploader, so the session survived.
  assert.equal((await call(mock, '/api/upload/status')).json.session_id, session.sid);
  assert.ok(mock.state.stats.ws_protocol_errors >= 3);

  const { ws } = await authorize(mock, session);
  ws.send({ op: 'seg', seg: 0 });
  ws.sendFrame(2, crypto.randomBytes(MiB), { fin: false });
  ws.sendFrame(2, crypto.randomBytes(8)); // a new binary start simply restarts the message
  assert.deepEqual(await ws.next(), { op: 'error', error: 'bad segment' });
  ws.send({ op: 'seg', seg: 0 });
  for (let i = 0; i < 9; i++) ws.sendFrame(i === 0 ? 2 : 0, Buffer.alloc(MiB), { fin: false });
  await ws.closed; // more than 8 MiB in one message
});

test('a full cache answers "busy"; a sequential uploader that retries still installs byte-exact', async (t) => {
  const mock = await fast(t, { verify: true, slots: 4, preparingTimeoutMs: 60000 });
  const data = crypto.randomBytes(9 * MiB + 321);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const session = await openSession(mock, { total_bytes: data.length });
  const { ws, ready } = await authorize(mock, session);
  assert.equal(ready.demand_window, 1);
  const segment = (seg) => data.subarray(seg * MiB, Math.min(data.length, (seg + 1) * MiB));
  const nsegs = Math.ceil(data.length / MiB);

  // Nobody is reading yet: four slots take four segments, the fifth has nowhere to go.
  for (let seg = 0; seg < 4; seg++) {
    ws.send({ op: 'seg', seg });
    ws.sendBinary(segment(seg));
    assert.equal((await ws.next()).op, 'ack');
  }
  ws.send({ op: 'seg', seg: 4 });
  ws.sendBinary(segment(4));
  const busy = await ws.next();
  assert.deepEqual([busy.op, busy.seg, busy.rx_bytes], ['busy', 4, MiB]);
  assert.ok(busy.rx_us >= 1);
  const status = (await call(mock, '/api/upload/status')).json;
  assert.deepEqual([status.received, status.resident, status.slots_used, status.slots, status.header_ready], [4 * MiB, 4 * MiB, 4, 4, true]);

  // Legacy sequential upload (the pre-demand protocol, as in upstream's own e2e client):
  // send in order, serve seeks first, retry "busy" after 50 ms.
  assert.equal((await call(mock, '/api/queue/attach', { id: session.id, owner: OWNER, path: `live:${session.sid}` })).status, 200);
  const acked = new Set([0, 1, 2, 3]);
  const detour = [];
  let cursor = 0;
  let busyReplies = 0;
  let sessionGone = false;
  const sendAndWait = async (seg) => {
    ws.send({ op: 'seg', seg });
    ws.sendBinary(segment(seg));
    for (;;) {
      const reply = await ws.next(10000);
      if (reply.op === 'ack') { acked.add(reply.seg); return true; }
      if (reply.op === 'busy') { busyReplies++; return false; }
      if (reply.op === 'error') {
        // The console frees the session the moment the package is playable; a
        // resend that was already on its way then bounces. The job state decides.
        sessionGone = true;
        return true;
      }
      assert.equal(reply.op, 'seek', JSON.stringify(reply));
      if (!detour.includes(reply.seg)) detour.push(reply.seg);
    }
  };
  while (!sessionGone) {
    let seg;
    if (detour.length) seg = detour.shift();
    else {
      while (cursor < nsegs && acked.has(cursor)) cursor++;
      if (cursor >= nsegs) break;
      seg = cursor++;
    }
    if (!(await sendAndWait(seg))) {
      if (!detour.includes(seg)) detour.unshift(seg);
      await sleep(50);
    }
  }
  assert.equal(acked.size, nsegs, 'every segment was acknowledged at least once');
  // Everything is acknowledged, but evicted segments may still be asked for again.
  let state = mock.state.queue[0].state;
  while (state === 'installing') {
    const reply = sessionGone ? null : await ws.next(100).catch(() => null);
    if (reply && reply.op === 'seek') await sendAndWait(reply.seg);
    else if (sessionGone) await sleep(20);
    state = mock.state.queue[0].state;
  }
  assert.equal(state, 'completed');
  assert.equal(mock.state.installs[0].sha256, sha256);
  assert.equal(mock.state.stats.busy, busyReplies + 1);
  assert.ok(mock.state.stats.evictions >= nsegs - 4, `evictions: ${mock.state.stats.evictions}`);
  ws.destroy();
});

test('prompts follow the installer: installing, finishing, ready to play', async (t) => {
  const mock = await fast(t, { speed: 6 * MiB, finalizeMs: 100 });
  const uploader = uploaderFor(t, mock, { pingAfterMs: 2000 });
  const file = randomFile(5 * MiB + 11);
  const [id] = await uploader.enqueue([file]);
  mock.pauseAt(100);
  const running = uploader.upload(id, file);
  const preparing = await mock.waitForJob(id, 'preparing', 3000);
  assert.equal(preparing.prompt, '');
  await mock.waitForJob(id, 'installing', 5000);
  const early = await until(async () => {
    const poll = (await call(mock, '/api/poll')).json;
    return poll.downloaded_bytes > 0 && poll.downloaded_bytes < file.size ? poll : null;
  }, 5000, 'transfer under way');
  assert.equal(early.status, 'transferring');
  assert.equal(early.prompt_message, 'Installing package Neon Drift: Afterburn...');
  assert.equal(early.is_installing, true);
  assert.equal(early.total_bytes, file.size);
  assert.equal(early.title_id, 'PPSA10001');
  assert.equal(early.pkg_kind, 'base');

  // Held at 100%: every byte delivered, the system still finalising.
  await until(() => mock.state.paused, 8000, 'paused at 100%');
  const finishing = await until(async () => {
    const entry = (await call(mock, '/api/queue')).json.jobs[0];
    return entry.downloaded_bytes === file.size ? entry : null;
  }, 3000, 'queue caught up');
  assert.equal(finishing.state, 'installing');
  assert.equal(finishing.progress, 100);
  assert.equal(finishing.prompt, 'Finishing installation of Neon Drift: Afterburn...');
  assert.equal((await call(mock, '/api/poll')).json.status, 'installing');
  assert.equal((await call(mock, '/api/upload/status')).json.active, true, 'the session lives until finalisation ends');
  mock.resume();
  const result = await running;
  assert.equal(result.outcome, 'complete', result.error);
  assert.equal(result.job.prompt, 'Neon Drift: Afterburn is ready to play!');
});

test('skipTo fast-forwards a large sparse install so it can be frozen mid-way in seconds', async (t) => {
  const { buildPkg } = await import('../tools/make-fixtures.mjs');
  const big = await buildPkg({ path: path.join(tmp, 'big-sparse.pkg'), titleId: 'PPSA10002', title: 'Hollow Tides', size: 1500 * MiB + 77 });
  const mock = await fast(t, { verify: true });
  const uploader = uploaderFor(t, mock);
  mock.skipTo(60);
  mock.pauseAt(62);
  const [id] = await uploader.enqueue([big]);
  const running = uploader.upload(id, big);
  await until(() => mock.state.paused, 10000, 'paused after the jump');
  const frozen = (await call(mock, '/api/poll')).json;
  assert.ok(frozen.progress >= 62 && frozen.progress < 64, `progress ${frozen.progress}`);
  assert.equal(frozen.status, 'transferring');
  mock.skipTo(100);
  mock.resume();
  const result = await running;
  assert.equal(result.outcome, 'complete', result.error);
  assert.equal(result.job.downloaded_bytes, big.size);
  const install = mock.state.installs[0];
  assert.ok(install.bytesSkipped > 1200 * MiB, `skipped ${install.bytesSkipped}`);
  assert.equal(install.bytesRead + install.bytesSkipped, big.size);
  assert.equal(install.sha256, null, 'a fast-forwarded stream cannot be verified');
  assert.ok(result.stats.acked < 200, 'the uploader was only asked for a fraction of the file');
});

test('legacy single-install routes answer like the console', async (t) => {
  const mock = await fast(t);
  const missing = await call(mock, '/api/install', {});
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.json, { success: false, error: 'Missing package path' });
  const live = await call(mock, '/api/install', { path: 'live:0123456789abcdef' });
  assert.equal(live.status, 500);
  assert.deepEqual(live.json, { success: false, error: 'Failed to start live install (code -1)' });
  assert.deepEqual((await call(mock, '/api/cancel', {})).json, { success: false, error: 'No active installation to cancel' });
  assert.deepEqual((await call(mock, '/api/detach', {})).json, { success: true, update_skipped: false });
  assert.deepEqual((await call(mock, '/api/install', { path: '/mnt/usb0/a.pkg', update_path: '/mnt/usb0/b.pkg' })).json, { success: true, message: 'Base and update queued' });
  assert.equal((await mock.waitForJob(1, 'failed', 3000)).path, '/mnt/usb0/a.pkg');
});

// ───────────────────────── cancellation and failure paths ─────────────────────────

test('canceling the active install goes through "canceling" and frees the console', async (t) => {
  const mock = await fast(t, { speed: 3 * MiB, cancelCleanupMs: 400 });
  const uploader = uploaderFor(t, mock);
  const first = randomFile(9 * MiB + 4321, { fileKey: 'first' });
  const second = randomFile(2 * MiB + 1, { titleId: 'PPSA10002', title: 'Hollow Tides', contentId: 'UP9000-PPSA10002_00-HOLLOWTIDES00000', fileKey: 'second' });
  const [firstId, secondId] = await uploader.enqueue([first, second]);
  const running = uploader.upload(firstId, first);
  await mock.waitForJob(firstId, 'installing', 5000);
  await until(() => mock.state.queue[0].downloaded_bytes > 0, 5000, 'some progress');
  const midway = (await call(mock, '/api/queue')).json.jobs[0];
  assert.equal(midway.prompt, 'Installing package Neon Drift: Afterburn...');
  assert.ok(midway.progress > 0 && midway.progress < 100);

  const sawCanceling = mock.waitForJob(firstId, 'canceling', 3000);
  assert.deepEqual((await call(mock, '/api/queue/cancel', { id: firstId })).json, { success: true });
  const canceling = await sawCanceling;
  assert.equal(canceling.error, 'Canceled');
  assert.equal((await call(mock, '/api/queue')).json.active_id, firstId, 'the console stays busy while it cleans up');
  const canceled = await mock.waitForJob(firstId, 'canceled', 3000);
  assert.equal(canceled.prompt, 'Installation was canceled');
  assert.ok(canceled.downloaded_bytes < first.size);
  assert.equal((await running).outcome, 'canceled');
  assert.equal((await call(mock, '/api/upload/status')).json.active, false);
  assert.equal((await call(mock, '/api/poll')).json.status, 'canceled');
  assert.deepEqual(mock.state.installed, {});
  assert.equal(mock.state.failures[0].outcome, 'canceled');

  // The next job gets its turn, and a canceled job can be retried from scratch.
  mock.setSpeed(0);
  assert.equal((await uploader.upload(secondId, second)).outcome, 'complete');
  await uploader.retryJob(firstId);
  const retried = await uploader.upload(firstId, first);
  assert.equal(retried.outcome, 'complete', retried.error);
  assert.equal(retried.job.order, 3);
  assert.deepEqual(Object.keys(mock.state.installed).sort(), ['PPSA10001', 'PPSA10002']);
});

test('heartbeat expiry cancels queued jobs but leaves the active one stuck in "canceling" until its owner returns', async (t) => {
  const mock = await fast(t, { heartbeatTimeoutMs: 900, speed: MiB });
  const uploader = uploaderFor(t, mock, { heartbeatMs: 100 });
  const active = randomFile(9 * MiB + 4321, { fileKey: 'active' });
  const waiting = randomFile(2 * MiB + 1, { titleId: 'PPSA10002', title: 'Hollow Tides', contentId: 'UP9000-PPSA10002_00-HOLLOWTIDES00000', fileKey: 'waiting' });
  const [activeId, waitingId] = await uploader.enqueue([active, waiting]);
  const running = uploader.upload(activeId, active, { cancelOnFailure: false });
  await mock.waitForJob(activeId, 'installing', 5000);
  await sleep(1300);
  assert.equal(mock.state.queue[0].state, 'installing', 'heartbeats keep the owner alive');

  uploader.stopHeartbeat();
  assert.equal((await mock.waitForJob(waitingId, 'canceled', 5000)).error, 'Canceled');
  assert.equal((await mock.waitForJob(activeId, 'canceling', 5000)).error, 'Canceled');
  assert.equal((await call(mock, '/api/upload/status')).json.active, false, 'the upload session is gone');
  await sleep(1200);
  const stuck = (await call(mock, '/api/queue')).json;
  assert.equal(stuck.active_id, activeId, 'upstream never finalises a job whose owner stays silent');
  assert.equal(stuck.jobs[0].state, 'canceling');
  assert.equal(stuck.jobs[0].prompt, 'Installing package Neon Drift: Afterburn...', 'even its prompt is frozen');

  // Other uploaders are locked out behind it.
  const other = await call(mock, '/api/queue', { jobs: [job({ owner: 'd'.repeat(64), title_id: 'PPSA10003' })] });
  await call(mock, '/api/queue/heartbeat', { owner: 'd'.repeat(64) });
  await sleep(250);
  assert.equal(mock.state.queue.find((entry) => entry.id === other.json.ids[0]).state, 'queued');

  await uploader.sendHeartbeat();
  const released = await mock.waitForJob(activeId, 'canceled', 3000);
  assert.equal(released.prompt, 'Installation was canceled');
  await until(async () => (await call(mock, '/api/queue')).json.active_id !== activeId, 3000, 'queue released');
  await running;
});

test('a job that is never uploaded times out of "preparing"', async (t) => {
  const mock = await fast(t, { preparingTimeoutMs: 300 });
  const added = await call(mock, '/api/queue', { jobs: [job()] });
  const id = added.json.ids[0];
  const heartbeat = setInterval(() => call(mock, '/api/queue/heartbeat', { owner: OWNER }).catch(() => {}), 100);
  t.after(() => clearInterval(heartbeat));
  await mock.waitForJob(id, 'preparing', 3000);
  const canceled = await mock.waitForJob(id, 'canceled', 3000);
  assert.equal(canceled.error, 'Canceled');
  assert.equal((await call(mock, '/api/queue')).json.active_id, 0);
});

test('an uploader that disconnects mid-install cancels it; before attach only the session is lost', async (t) => {
  const mock = await fast(t, { speed: 2 * MiB, preparingTimeoutMs: 60000 });
  const uploader = uploaderFor(t, mock);
  const file = randomFile(9 * MiB + 4321);
  const [id] = await uploader.enqueue([file]);
  let context;
  const running = uploader.upload(id, file, { onReady: (ctx) => { context = ctx; } });
  await mock.waitForJob(id, 'installing', 5000);
  await until(() => mock.state.queue[0].downloaded_bytes > 0, 5000, 'some progress');
  context.dropSocket();
  const canceled = await mock.waitForJob(id, 'canceled', 3000);
  assert.equal(canceled.error, '', 'nobody asked the queue to cancel: the installer was canceled under it');
  assert.equal(canceled.prompt, 'Installation was canceled');
  assert.equal((await running).outcome, 'canceled');
  assert.equal(mock.state.stats.uploader_disconnects, 1);
  assert.deepEqual(mock.state.installed, {});

  // Same again, but the socket dies while the job is still "preparing".
  const session = await openSession(mock, { file_key: 'second' });
  const { ws } = await authorize(mock, session);
  ws.send({ op: 'seg', seg: 0 });
  ws.sendBinary(crypto.randomBytes(MiB));
  assert.equal((await ws.next()).op, 'ack');
  assert.equal((await call(mock, '/api/upload/status')).json.header_ready, true);
  ws.destroy();
  await until(async () => !(await call(mock, '/api/upload/status')).json.active, 3000, 'session dropped');
  assert.equal(mock.state.queue.find((entry) => entry.id === session.id).state, 'preparing');
  assert.equal((await call(mock, '/api/queue/attach', { id: session.id, owner: OWNER, path: `live:${session.sid}` })).status, 400, 'the old session cannot be attached');
  const again = await call(mock, '/api/upload/init', { filename: 'game.pkg', total: session.request.total_bytes, owner: OWNER, queue_id: session.id });
  assert.equal(again.status, 200);
  assert.notEqual(again.json.session_id, session.sid);
});

test('a silent upload socket is closed after the idle timeout unless it pings', async (t) => {
  const mock = await fast(t, { wsIdleTimeoutMs: 600, speed: 4 * MiB, finalizeMs: 30 });
  const uploader = uploaderFor(t, mock, { pingAfterMs: 120 });
  const file = randomFile(5 * MiB + 11);

  // With pings the install survives a pause much longer than the idle timeout.
  mock.pauseAt(30);
  const [id] = await uploader.enqueue([file]);
  const running = uploader.upload(id, file);
  await until(() => mock.state.paused, 5000, 'paused mid-install');
  const frozen = (await call(mock, '/api/poll')).json.downloaded_bytes;
  assert.ok(frozen > 0 && frozen < file.size);
  await sleep(1500); // well past the idle timeout
  assert.equal((await call(mock, '/api/poll')).json.downloaded_bytes, frozen, 'progress is frozen while paused');
  const paused = (await call(mock, '/api/queue')).json.jobs[0];
  assert.equal(paused.state, 'installing');
  assert.equal(paused.downloaded_bytes, frozen, 'the queue mirrors the installer on every scheduler pass');
  mock.resume();
  const result = await running;
  assert.equal(result.outcome, 'complete', result.error);
  assert.ok(result.stats.pongs >= 3, `pongs: ${result.stats.pongs}`);

  // Without pings the console drops the socket and cancels the install.
  const silent = randomFile(5 * MiB + 11, { titleId: 'PPSA10002', title: 'Hollow Tides', contentId: 'UP9000-PPSA10002_00-HOLLOWTIDES00000', fileKey: 'silent' });
  mock.pauseAt(30);
  const [silentId] = await uploader.enqueue([silent]);
  const doomed = uploader.upload(silentId, silent, { ping: false });
  const canceled = await mock.waitForJob(silentId, 'canceled', 5000);
  assert.equal(canceled.prompt, 'Installation was canceled');
  assert.equal(mock.state.stats.ws_idle_timeouts, 1);
  mock.resume();
  assert.equal((await doomed).outcome, 'canceled');
});

test('failNext fails the install with the given message, at finalization or mid-transfer', async (t) => {
  const mock = await fast(t, { speed: 16 * MiB });
  const uploader = uploaderFor(t, mock);
  const file = randomFile(5 * MiB + 11);

  mock.failNext('Installation timed out during finalization');
  const first = await uploader.install(file);
  assert.equal(first.outcome, 'failed');
  assert.equal(first.error, 'Installation timed out during finalization');
  assert.equal(first.job.state, 'failed');
  assert.equal(first.job.prompt, 'Installation timed out during finalization');
  assert.equal(first.job.downloaded_bytes, file.size, 'the transfer itself had finished');
  assert.equal((await call(mock, '/api/poll')).json.error_code, -24);
  assert.deepEqual(mock.state.installed, {});
  assert.equal(mock.state.installs.length, 0);
  assert.equal(mock.state.failures[0].error, 'Installation timed out during finalization');
  assert.equal((await call(mock, '/api/upload/status')).json.active, false);

  // The request was consumed: a retry of the same job now succeeds.
  await uploader.retryJob(first.id);
  assert.equal((await uploader.upload(first.id, file)).outcome, 'complete');

  mock.failNext('System install error: 0x80B21104', { at: 'now' });
  const other = randomFile(5 * MiB + 11, { titleId: 'PPSA10002', title: 'Hollow Tides', contentId: 'UP9000-PPSA10002_00-HOLLOWTIDES00000', fileKey: 'other' });
  const second = await uploader.install(other);
  assert.equal(second.job.state, 'failed');
  assert.equal(second.job.error, 'System install error: 0x80B21104');
  assert.ok(second.job.downloaded_bytes < other.size, 'failed while bytes were still flowing');
  assert.deepEqual(Object.keys(mock.state.installed), ['PPSA10001']);
});

test('attach fails when no storage has room, and finished jobs expire by TTL', async (t) => {
  const mock = await fast(t, { storage: { internal: { free: MiB, total: 100 * MiB } }, finishedTtlSeconds: 1 });
  const uploader = uploaderFor(t, mock);
  const result = await uploader.install(randomFile(2 * MiB + 1));
  assert.equal(result.outcome, 'failed');
  assert.equal(result.stats.errors[0], 'Invalid queue request or job is no longer available', 'attach is refused with the generic queue error');
  assert.equal(result.job.state, 'failed');
  // The job first reads "Could not start browser install (code -10)"; upstream
  // then overwrites that with the installer's (empty) prompt on the next scheduler pass.
  assert.match(result.job.error, /^(Could not start browser install \(code -10\)|Installation failed)$/);
  await until(() => mock.state.queue[0]?.error === 'Installation failed', 900, 'attach error replaced');
  assert.equal((await call(mock, '/api/upload/status')).json.active, false);
  assert.equal((await mock.waitForJob(result.id, 'cleared', 3000)).state, 'cleared');
  assert.equal((await call(mock, '/api/queue')).text, '{"active_id":0,"jobs":[]}');
});

test('two consoles in one process do not interfere', async (t) => {
  const one = await fast(t, { verify: true, name: 'Living room', installed: { CUSA20001: 'v01.00' } });
  const two = await fast(t, { verify: true, name: 'Bedroom', slots: 4 });
  assert.notEqual(one.port, two.port);
  assert.notEqual(one.wsPort, two.wsPort);
  const a = randomFile(9 * MiB + 4321);
  const b = randomFile(14 * MiB + 777, { titleId: 'PPSA10002', title: 'Hollow Tides', contentId: 'UP9000-PPSA10002_00-HOLLOWTIDES00000' });
  const [first, second] = await Promise.all([uploaderFor(t, one).install(a), uploaderFor(t, two).install(b)]);
  assert.equal(first.outcome, 'complete', first.error);
  assert.equal(second.outcome, 'complete', second.error);
  assert.equal(first.id, 1);
  assert.equal(second.id, 1);
  assert.equal(one.state.installs.length, 1);
  assert.equal(two.state.installs.length, 1);
  assert.equal(one.state.installs[0].sha256, a.sha256);
  assert.equal(two.state.installs[0].sha256, b.sha256);
  assert.deepEqual(one.state.installed, { CUSA20001: 'v01.00', PPSA10001: 'v1.00' });
  assert.deepEqual(two.state.installed, { PPSA10002: 'v1.00' });
  assert.equal(one.state.stats.evictions, 0);
  assert.ok(two.state.stats.evictions > 0);
  assert.equal((await call(one, '/__mock/state')).json.name, 'Living room');

  await one.close();
  await assert.rejects(fetch(`${one.url}/api/version`), 'a closed console stops listening');
  assert.equal((await call(two, '/api/version')).text, '1.5.1');
});
