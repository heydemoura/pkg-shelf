#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Differential check of tools/mock-console.mjs against the real thing.
//
// Every scenario below runs twice: once against the unmodified upstream C
// sources of PKG Manager (tools/lib/upstream-harness.c: install queue,
// installer, WebSocket transport, segment cache, app database reader) and
// once against the mock. Each run writes a transcript of what an uploader can
// observe (REST replies, queue snapshots, WebSocket messages, socket closes).
// The two transcripts must be identical, apart from session ids and timings.
//
//   node tools/lib/upstream-diff.mjs                 run the quick scenarios
//   node tools/lib/upstream-diff.mjs --slow          also the 90 s / 20 s timeouts
//   node tools/lib/upstream-diff.mjs --verbose wsProtocol
//
// Needs a C compiler and a PKG Manager checkout (PKG_MANAGER_SRC, default
// ~/ref/ps5-pkg-manager). The first run compiles upstream once (about half a
// minute, mostly SQLite); the binary is cached under .cache/oracle/.
//
// Known, deliberate limits of the comparison:
//   - the harness has no REST layer; scenarios call the functions its routes
//     call, the mock is driven over HTTP;
//   - upstream's host build has no PS5: it reads the stream front to back and
//     finishes at once, so byte counters during a transfer are not compared;
//   - nothing is ever really installed on the upstream side, so scenarios use
//     a fresh title for every install.

import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { startMockConsole } from '../mock-console.mjs';
import { buildPkg } from '../make-fixtures.mjs';
import { createReferenceUploader } from './reference-uploader.mjs';
import { buildUpstreamHarness } from './oracle.mjs';
import { RawWs } from './raw-ws.mjs';

const MiB = 1024 * 1024;
const OWNER = 'a'.repeat(64);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// ───────────────────────── the two consoles ─────────────────────────

/** Upstream C behind a line protocol, plus a thin REST front so the reference uploader can talk to it. */
class UpstreamConsole {
  static async start(bin, { slots = 64, env = {} } = {}) {
    const self = new UpstreamConsole();
    self.work = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-shelf-upstream-'));
    self.wsPort = await freePort();
    const sandbox = {
      PKG_TMP_DIR: self.work, PKG_SETTINGS_PATH: path.join(self.work, 'settings.json'), PKG_CACHE_DIR: self.work,
      PKG_USER_APP_DIR: path.join(self.work, 'app'), PKG_ADDCONT_DIR: path.join(self.work, 'addcont'),
      PKG_USER_PATCH_DIR: path.join(self.work, 'patch'), PKG_APPMETA_DIR: path.join(self.work, 'appmeta'),
      PKG_USER_APPMETA_DIR: path.join(self.work, 'user-appmeta'),
    };
    self.child = spawn(bin, [String(self.wsPort), String(slots)], { env: { ...process.env, ...sandbox, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
    self.replies = [];
    self.waiters = [];
    self.chain = Promise.resolve();
    let buffered = '';
    self.child.stdout.on('data', (chunk) => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        if (!line.startsWith('@@')) continue; // upstream log output
        if (self.waiters.length) self.waiters.shift()(line.slice(2));
        else self.replies.push(line.slice(2));
      }
    });
    const hello = await self.read();
    if (hello !== 'READY') throw new Error(`upstream harness did not start: ${hello}`);
    await self.startRest();
    return self;
  }

  read() {
    return new Promise((resolve) => {
      if (this.replies.length) resolve(this.replies.shift());
      else this.waiters.push(resolve);
    });
  }

  /** One command, one reply; commands are serialised. */
  command(text) {
    this.chain = this.chain.then(() => {
      this.child.stdin.write(`${text}\n`);
      return this.read();
    });
    return this.chain;
  }

  async enqueueText(json) {
    const [rc, ...ids] = (await this.command(`enqueue ${json}`)).split(' ').map(Number);
    return { rc, ids };
  }
  enqueue(body) { return this.enqueueText(JSON.stringify(body)); }
  queueText() { return this.command('queue'); }
  async queue() { return JSON.parse(await this.queueText()); }
  async open(id, total, owner, filename, meta) {
    const [rc, sid, offset] = (await this.command(`open ${id} ${total} ${owner} ${filename}`)).split(' ');
    if (Number(rc) === 0 && meta) {
      await this.command(`meta ${owner} ${sid} ${meta.title_id || '-'} ${meta.app_version || '-'} ${meta.pkg_type || '-'} ${meta.title_name || ''}`);
    }
    return { rc: Number(rc), sid: sid === '-' ? '' : sid, offset: Number(offset) };
  }
  async attach(id, owner, livePath) { return Number(await this.command(`attach ${id} ${owner} ${livePath}`)); }
  async cancel(id) { return Number(await this.command(`cancel ${id}`)); }
  async retry(id) { return Number(await this.command(`retry ${id}`)); }
  async clear() { return Number(await this.command('clear')); }
  async heartbeat(owner) { return Number(await this.command(`heartbeat ${owner}`)); }
  async disconnect(owner) { return Number(await this.command(`disconnect ${owner}`)); }
  statusText() { return this.command('status'); }
  async status() { return JSON.parse(await this.statusText()); }
  pollText() { return this.command('poll'); }
  async poll() { return JSON.parse(await this.pollText()); }
  async uploadCancel(owner, sid) { return Number(await this.command(`ucancel ${owner} ${sid || '-'}`)); }
  async finish() {
    const [rc, livePath] = (await this.command('finish')).split(' ');
    return { rc: Number(rc), path: livePath === '-' ? '' : livePath };
  }
  async check(titleId, kind, contentId, version) {
    return JSON.parse(await this.command(`check ${titleId} ${kind} ${contentId || '-'} ${version || '-'}`));
  }

  /** The glue of src/http_server.c for the routes an uploader uses; everything behind it is upstream. */
  async startRest() {
    this.server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString();
      let body = {};
      try {
        body = text ? JSON.parse(text) : {};
      } catch { /* not JSON */ }
      const send = (code, payload) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
      };
      const queueReply = (rc) => send(rc === 0 ? 200 : 400, rc === 0 ? { success: true }
        : { success: false, error: rc === -2 ? 'This install is managed by PS5. Use PS5 Notifications.' : 'Invalid queue request or job is no longer available' });
      const url = req.url.split('?')[0];
      if (url === '/api/queue' && req.method === 'GET') return send(200, await this.queueText());
      if (url === '/api/queue') {
        const added = await this.enqueueText(text);
        return added.rc === 0 ? send(200, { success: true, ids: added.ids }) : queueReply(added.rc);
      }
      if (url === '/api/queue/cancel') return queueReply(await this.cancel(body.id));
      if (url === '/api/queue/retry') return queueReply(await this.retry(body.id));
      if (url === '/api/queue/attach') return queueReply(await this.attach(body.id, body.owner, body.path));
      if (url === '/api/queue/heartbeat') return queueReply(await this.heartbeat(body.owner));
      if (url === '/api/queue/disconnect') return queueReply(await this.disconnect(body.owner));
      if (url === '/api/queue/clear') return queueReply(await this.clear());
      if (url === '/api/upload/init') {
        const opened = await this.open(body.queue_id, body.total, body.owner, body.filename, body);
        if (opened.rc === -2) return send(409, { success: false, error: 'Another upload is active' });
        if (opened.rc !== 0) return send(400, { success: false, error: 'Cannot start upload session' });
        return send(200, { success: true, session_id: opened.sid, offset: opened.offset, ws_port: this.wsPort });
      }
      if (url === '/api/upload/status') return send(200, await this.statusText());
      if (url === '/api/upload/cancel') {
        const rc = await this.uploadCancel(body.owner, body.session_id);
        return send(rc === 0 ? 200 : 409, rc === 0 ? { success: true } : { success: false, error: 'Session belongs to another window' });
      }
      if (url === '/api/poll') return send(200, await this.pollText());
      return send(404, { error: 'Not found' });
    });
    await new Promise((resolve) => { this.server.listen(0, '127.0.0.1', resolve); });
    this.url = `http://127.0.0.1:${this.server.address().port}`;
  }

  async close() {
    this.server.close();
    this.server.closeAllConnections?.();
    this.child.stdin.write('quit\n');
    await new Promise((resolve) => {
      const timer = setTimeout(() => this.child.kill('SIGKILL'), 3000);
      this.child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(this.work, { recursive: true, force: true });
  }
}

/** The mock, addressed with the same vocabulary. */
class MockConsoleTarget {
  static async start({ slots = 64, mock = {} } = {}) {
    const self = new MockConsoleTarget();
    // Upstream's host build has no system installer: no pacing, no finalisation.
    self.mock = await startMockConsole({ slots, checkingMs: 0, speed: 0, finalizeMs: 0, ...mock });
    self.url = self.mock.url;
    self.wsPort = self.mock.wsPort;
    return self;
  }

  async call(pathname, body) {
    const init = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) };
    const response = await fetch(this.url + pathname, init);
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch { /* plain text */ }
    return { status: response.status, text, json };
  }

  code(reply) {
    if (reply.status === 200) return 0;
    const error = reply.json?.error || '';
    return error.startsWith('Queue is full') ? -3 : error.startsWith('This install is managed') ? -2 : -1;
  }

  async enqueueText(json) {
    const reply = await this.call('/api/queue', json);
    return { rc: this.code(reply), ids: reply.json?.ids || [] };
  }
  enqueue(body) { return this.enqueueText(JSON.stringify(body)); }
  async queueText() { return (await this.call('/api/queue')).text; }
  async queue() { return (await this.call('/api/queue')).json; }
  async open(id, total, owner, filename, meta = {}) {
    const reply = await this.call('/api/upload/init', { filename, total, owner, queue_id: id, ...meta });
    return { rc: reply.status === 200 ? 0 : reply.status === 409 ? -2 : -1, sid: reply.json?.session_id || '', offset: reply.json?.offset ?? 0 };
  }
  async attach(id, owner, livePath) { return this.code(await this.call('/api/queue/attach', { id, owner, path: livePath })); }
  async cancel(id) { return this.code(await this.call('/api/queue/cancel', { id })); }
  async retry(id) { return this.code(await this.call('/api/queue/retry', { id })); }
  async clear() { return this.code(await this.call('/api/queue/clear', {})); }
  async heartbeat(owner) { return this.code(await this.call('/api/queue/heartbeat', { owner })); }
  async disconnect(owner) { return this.code(await this.call('/api/queue/disconnect', { owner })); }
  async statusText() { return (await this.call('/api/upload/status')).text; }
  async status() { return (await this.call('/api/upload/status')).json; }
  async pollText() { return (await this.call('/api/poll')).text; }
  async poll() { return (await this.call('/api/poll')).json; }
  async uploadCancel(owner, sid) { return (await this.call('/api/upload/cancel', { owner, session_id: sid })).status === 200 ? 0 : -1; }
  async finish() {
    const reply = await this.call('/api/upload/finish', {});
    return { rc: reply.status === 200 ? 0 : -1, path: reply.json?.path || '' };
  }
  async check(titleId, kind, contentId, version) {
    return (await this.call('/api/upload/check', { title_id: titleId, pkg_type: kind, content_id: contentId || '', app_version: version || '' })).json;
  }
  close() { return this.mock.close(); }
}

// ───────────────────────── scenario helpers ─────────────────────────

const job = (overrides = {}) => ({
  owner: OWNER, file_key: 'k', title_id: 'PPSA10001', title_name: 'Neon Drift: Afterburn',
  content_id: 'UP9000-PPSA10001_00-NEONDRIFTAFTERBU', kind: 'base', version: 'v1.00', total_bytes: 3 * MiB, ...overrides,
});

/** Session ids and receive timings are the only legitimate differences. */
function normalise(text) {
  return String(text)
    .replace(/"rx_us":\d+/g, '"rx_us":<US>')
    .replace(/"session_id":"[0-9a-f]{8,}"/g, '"session_id":"<SID>"')
    .replace(/live:[0-9a-f]{8,}/g, 'live:<SID>');
}

async function waitState(target, id, states, timeoutMs = 10000) {
  const wanted = [].concat(states);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const entry = (await target.queue()).jobs.find((candidate) => candidate.id === id);
    if (entry && wanted.includes(entry.state)) return entry;
    if (Date.now() > deadline) throw new Error(`job ${id} did not become ${wanted.join('/')} (now ${entry ? entry.state : 'missing'})`);
    await sleep(20);
  }
}

async function waitProgress(target, id) {
  for (;;) {
    const entry = (await target.queue()).jobs.find((candidate) => candidate.id === id);
    if (!entry || entry.downloaded_bytes > 0) return;
    await sleep(10);
  }
}

const jobLine = (entry) => (entry
  ? `${entry.id}/${entry.order}/${entry.run_id} ${entry.state} error="${entry.error}" prompt="${entry.prompt}" ${entry.downloaded_bytes}/${entry.total_bytes} ${entry.progress}`
  : 'missing');

const queueLine = (queue) => `active=${queue.active_id} ${queue.jobs.map((entry) => `${entry.id}/${entry.order}/${entry.run_id}:${entry.state}:${entry.file_key || entry.path}:${entry.source_id}:${entry.error}`).join(' | ')}`;

async function authorisedSocket(target, session, filename, total) {
  const ws = await RawWs.connect(target.wsPort);
  ws.send({ op: 'init', filename, total, owner: OWNER, session_id: session.sid });
  return { ws, ready: normalise(await ws.describe()) };
}

// ───────────────────────── scenarios ─────────────────────────

const scenarios = {
  /** Every reply of the upload socket, and what a vanished uploader does to its session. */
  async wsProtocol(target, out) {
    const total = 2 * MiB + 1000;
    const { ids } = await target.enqueue({ jobs: [job({ total_bytes: total })] });
    await waitState(target, ids[0], 'preparing');
    out(`finish without a session ${JSON.stringify(await target.finish())}`);
    const session = await target.open(ids[0], total, OWNER, 'game.pkg', { title_name: 'Neon Drift: Afterburn' });
    out(`open rc=${session.rc} offset=${session.offset} sid=${session.sid.length >= 16 ? '<SID>' : session.sid}`);
    out(`open again rc=${(await target.open(ids[0], total, OWNER, 'game.pkg')).rc}`);
    out(`status ${normalise(await target.statusText())}`);

    const ws = await RawWs.connect(target.wsPort);
    const say = async (label, message) => {
      ws.send(message);
      out(`${label} -> ${normalise(await ws.describe())}`);
    };
    await say('seg before init', { op: 'seg', seg: 0 });
    await say('ping before init', { op: 'ping' });
    await say('no op', '{"hello":1}');
    await say('finish before init', { op: 'finish' });
    await say('cancel before init', { op: 'cancel' });
    await say('status before init', { op: 'status' });
    await say('init without total', { op: 'init', filename: 'game.pkg' });
    await say('init total 0', { op: 'init', filename: 'game.pkg', total: 0 });
    await say('init wrong owner', { op: 'init', filename: 'game.pkg', total, owner: 'c'.repeat(64), session_id: session.sid });
    await say('init wrong session', { op: 'init', filename: 'game.pkg', total, owner: OWNER, session_id: '0123456789abcdef' });
    await say('init without owner', { op: 'init', filename: 'game.pkg', total });
    await say('init wrong name', { op: 'init', filename: 'other.pkg', total, owner: OWNER, session_id: session.sid });
    await say('init wrong total', { op: 'init', filename: 'game.pkg', total: total + 1, owner: OWNER, session_id: session.sid });
    await say('init, total as a string', `{"op":"init","filename":"game.pkg","total":"${total}","owner":"${OWNER}","session_id":"${session.sid}"}`);
    await say('ping', { op: 'ping' });
    await say('init again on the same socket', { op: 'init', filename: 'game.pkg', total, owner: OWNER, session_id: session.sid });
    ws.sendFrame(9, 'hi');
    out(`WebSocket ping -> ${await ws.describe()}`);

    const second = await RawWs.connect(target.wsPort);
    second.send({ op: 'init', filename: 'game.pkg', total, owner: OWNER, session_id: session.sid });
    out(`second uploader -> ${normalise(await second.describe())}`);
    second.destroy();

    const data = crypto.randomBytes(total);
    const segment = async (label, seg, payload, fragments) => {
      ws.send({ op: 'seg', seg });
      ws.sendBinary(payload, fragments);
      out(`${label} -> ${normalise(await ws.describe())}`);
    };
    await segment('segment 1, one byte short', 1, data.subarray(0, MiB - 1));
    await segment('segment 2 (last), too long', 2, data.subarray(0, MiB));
    await segment('segment 3, past the end', 3, data.subarray(0, 1000));
    await segment('segment 2', 2, data.subarray(2 * MiB));
    await segment('segment 0 in 7 fragments', 0, data.subarray(0, MiB), 7);
    await say('status', { op: 'status' });
    out(`REST status ${normalise(await target.statusText())}`);
    await say('finish while incomplete', { op: 'finish' });
    out(`REST finish while incomplete ${JSON.stringify(await target.finish())}`);
    await segment('segment 1', 1, data.subarray(MiB, 2 * MiB));
    await segment('segment 1 again', 1, data.subarray(MiB, 2 * MiB));
    ws.send('{"op":"seg","seg": 2}');
    ws.sendBinary(data.subarray(2 * MiB));
    out(`"seg": 2 -> ${normalise(await ws.describe())}`);
    ws.send('{"op":"seg","seg" : 2}');
    ws.sendBinary(data.subarray(0, MiB));
    out(`"seg" : 2 (read as 0) -> ${normalise(await ws.describe())}`);
    await say('unknown op', { op: 'dance' });
    ws.send({ op: 'sender_stats', read_wait_us: 1, ack_latency_us: 2, ack_count: 3, sent_count: 4, window: 2 });
    await say('status after sender_stats', { op: 'status' });
    await say('finish', { op: 'finish' });
    out(`REST status ${normalise(await target.statusText())}`);
    out(`REST finish ${normalise(JSON.stringify(await target.finish()))}`);

    ws.send({ op: 'seg', seg: 4000000000 }); // outside the 31-bit range: no pending segment
    ws.sendBinary(Buffer.alloc(8)); // so this is "binary without segment header"
    out(`binary without a usable seg header -> ${await ws.describe(1500)}`);
    await ws.closed;
    await sleep(150);
    out(`uploader that sent "finish" is gone: status ${normalise(await target.statusText())}`);
    out(`job ${jobLine((await target.queue()).jobs[0])}`);

    const third = await RawWs.connect(target.wsPort);
    third.send({ op: 'init', filename: 'game.pkg', total, owner: OWNER, session_id: session.sid });
    out(`third uploader -> ${normalise(await third.describe())}`);
    third.destroy();
    await sleep(200);
    out(`uploader without "finish" is gone: status ${normalise(await target.statusText())}`);
    out(`job ${jobLine((await target.queue()).jobs[0])}`);
    out(`cancel rc=${await target.cancel(ids[0])}`);
    out(`job ${jobLine(await waitState(target, ids[0], 'canceled'))}`);
  },

  /** A cache of four slots with nobody reading, and the "cancel" op. */
  async fullCache(target, out) {
    const total = 9 * MiB + 321;
    const { ids } = await target.enqueue({ jobs: [job({ total_bytes: total })] });
    await waitState(target, ids[0], 'preparing');
    const session = await target.open(ids[0], total, OWNER, 'game.pkg');
    const { ws, ready } = await authorisedSocket(target, session, 'game.pkg', total);
    out(`ready -> ${ready}`);
    const data = crypto.randomBytes(MiB);
    for (const seg of [0, 1, 2, 3, 4, 5, 1, 9, 9]) {
      ws.send({ op: 'seg', seg });
      ws.sendBinary(seg === 9 ? data.subarray(0, 321) : data);
      out(`segment ${seg} -> ${normalise(await ws.describe())}`);
    }
    out(`status ${normalise(await target.statusText())}`);
    ws.send({ op: 'cancel' });
    out(`cancel op -> ${await ws.describe(500)}`);
    await ws.closed;
    await sleep(100);
    out(`status ${normalise(await target.statusText())}`);
    out(`job ${jobLine((await target.queue()).jobs[0])}`);
    out(`upload cancel for the dead session rc=${await target.uploadCancel(OWNER, session.sid)}`);
    await target.cancel(ids[0]);
    await waitState(target, ids[0], 'canceled');
  },

  /** What POST /api/queue accepts. */
  async admission(target, out) {
    const raw = (fields) => `{"jobs":[{"owner":"${OWNER}",${fields},"title_id":"PPSA10001","kind":"base"}]}`;
    const bodies = [
      '{}', '{"jobs":[]}', '{"jobs":true}', '{"jobs":["x"]}', '{"jobs":[', '',
      JSON.stringify({ jobs: [job(), job({ kind: 'patch', file_key: 'b' })] }),
      JSON.stringify({ jobs: [job({ kind: 'dlc', content_id: '' })] }),
      JSON.stringify({ jobs: [job({ title_id: '' })] }),
      JSON.stringify({ jobs: [job({ file_key: '' })] }),
      JSON.stringify({ jobs: [job({ total_bytes: 0 })] }),
      JSON.stringify({ jobs: [job({ total_bytes: '3145728' })] }),
      JSON.stringify({ jobs: [job({ total_bytes: 1.5 })] }),
      JSON.stringify({ jobs: [job({ total_bytes: -5 })] }),
      JSON.stringify({ jobs: [job({ total_bytes: 256 * 1024 * MiB })] }),
      JSON.stringify({ jobs: [job({ total_bytes: 256 * 1024 * MiB + 1, file_key: 'too-big' })] }),
      JSON.stringify({ jobs: [job({ title_name: 'ル'.repeat(85), file_key: 'title-255-bytes' })] }),
      JSON.stringify({ jobs: [job({ title_name: 'ル'.repeat(86), file_key: 'title-258-bytes' })] }),
      JSON.stringify({ jobs: [job({ owner: 'b'.repeat(64), file_key: 'owner-64' })] }),
      JSON.stringify({ jobs: [job({ owner: 'b'.repeat(65), file_key: 'owner-65' })] }),
      JSON.stringify({ jobs: [job({ owner: 'short', file_key: 'owner-short' })] }),
      JSON.stringify({ jobs: [job({ title_name: null, version: null, content_id: null, file_key: 'nulls' })] }),
      JSON.stringify({ jobs: [job({ title_name: 5, file_key: 'number-title' })] }),
      JSON.stringify({ jobs: [job({ version: true, file_key: 'boolean-version' })] }),
      JSON.stringify({ jobs: [job({ total_bytes: true, file_key: 'boolean-total' })] }),
      JSON.stringify({ jobs: [job({ title_name: { a: 1 }, file_key: 'object-title' })] }),
      JSON.stringify({ jobs: [{ path: 'live:deadbeef' }] }),
      JSON.stringify({ jobs: [{ path: '' }] }),
      JSON.stringify({ jobs: [{ path: '/mnt/usb0/x.pkg' }] }),
      JSON.stringify({ jobs: [job({ file_key: 'twice' }), job({ file_key: 'twice' })] }),
      JSON.stringify({ jobs: [job({ file_key: 'twice' })] }),
      JSON.stringify({ jobs: [job({ file_key: 'k' })], extra: [1, 2] }),
      raw('"file_key":"esc\\u0041","total_bytes":7'),
      raw('"file_key":"nul\\u0000x","total_bytes":7'),
      raw('"file_key":"float","total_bytes":7.0'),
      raw('"file_key":"exponent","total_bytes":7e3'),
    ];
    for (const body of bodies) {
      const added = await target.enqueueText(body);
      out(`${body.replaceAll(OWNER, 'A*').slice(0, 110)} => rc=${added.rc} ids=${added.ids.join(',')}`);
    }
    await sleep(400);
    out(queueLine(await target.queue()));
  },

  /** Dependencies, blocking, retry, clear and disconnect. */
  async queueStates(target, out) {
    const other = 'd'.repeat(64);
    const added = await target.enqueue({ jobs: [
      job({ file_key: 'orphan-update', title_id: 'PPSA10002', kind: 'update' }),
      job({ file_key: 'orphan-dlc', title_id: 'PPSA10002', kind: 'dlc', content_id: 'UP9000-PPSA10002_00-AAAAAAAAAAAAAAAA' }),
      job({ file_key: 'base' }),
      job({ file_key: 'update', kind: 'update', version: 'v1.40' }),
      job({ file_key: 'dlc', kind: 'dlc', content_id: 'UP9000-PPSA10001_00-BBBBBBBBBBBBBBBB' }),
      job({ file_key: 'other', owner: other, title_id: 'PPSA10003' }),
    ] });
    out(`added rc=${added.rc} ids=${added.ids}`);
    await waitState(target, 3, 'preparing');
    const view = async (label) => out(`${label}: ${queueLine(await target.queue())}`);
    await view('base preparing');
    out(`retry aborted rc=${await target.retry(1)}, cancel aborted rc=${await target.cancel(1)}, cancel unknown rc=${await target.cancel(77)}`);
    out(`same file again ${JSON.stringify(await target.enqueue({ jobs: [job({ file_key: 'update', kind: 'update', version: 'v1.40' })] }))}`);
    out(`cancel base rc=${await target.cancel(3)}`);
    await waitState(target, 3, 'canceled');
    await waitState(target, 6, 'preparing');
    await view('base canceled');
    out(`clear rc=${await target.clear()}`);
    await view('cleared');
    out(`retry base rc=${await target.retry(3)}`);
    await view('base retried');
    out(`cancel other rc=${await target.cancel(6)}`);
    await waitState(target, 6, 'canceled');
    await waitState(target, 3, 'preparing');
    await view('base preparing again');
    out(`a base for the orphans ${JSON.stringify(await target.enqueue({ jobs: [job({ file_key: 'base2', title_id: 'PPSA10002' })] }))}`);
    out(`disconnect rc=${await target.disconnect(OWNER)}`);
    await waitState(target, 3, 'canceled');
    await sleep(350);
    await view('after disconnect');
    out(`retry a dependent rc=${await target.retry(4)}`);
    await sleep(350);
    await view('after retry of a dependent');
    out(`clear rc=${await target.clear()}`);
    await view('final');
  },

  /** Eligibility answers with a real app database on the upstream side. */
  async eligibility(target, out) {
    const cases = [
      ['PPSA10001', 'base', '', 'v1.00'], ['PPSA10001', 'update', '', 'v1.40'], ['PPSA10001', 'dlc', 'UP9000-PPSA10001_00-BBBBBBBBBBBBBBBB', ''],
      ['PPSA90090', 'base', '', '07.000.003'], ['PPSA90090', 'base', '', '07.000.004'], ['PPSA90090', 'base', '', ''],
      ['PPSA90090', 'update', '', '07.000.003'], ['PPSA90090', 'update', '', 'v7.04'], ['PPSA90090', 'update', '', '07.000.002'],
      ['PPSA90090', 'dlc', 'UP9000-PPSA90090_00-CCCCCCCCCCCCCCCC', ''],
      ['CUSA90091', 'update', '', '01.07'], ['CUSA90091', 'update', '', '01.08'], ['CUSA90091', 'base', '', '1.07'],
      ['short', 'base', '', 'v1'], ['PPSA9009!', 'base', '', 'v1'],
    ];
    for (const entry of cases) out(`${entry.join(' ')} => ${JSON.stringify(await target.check(...entry))}`);
  },

  /** Whole installs through the reference uploader, including what the console learns from segment 0. */
  async installs(target, out, dir) {
    const uploader = createReferenceUploader({ url: target.url, pollMs: 50, statusPollMs: 30, heartbeatMs: 500 });
    try {
      const ps4 = await buildPkg({ path: path.join(dir, 'ps4.pkg'), titleId: 'CUSA20002', title: 'Paper Kingdoms', version: '01.00', size: 24 * MiB + 77, fill: 'random' });
      const first = await uploader.install(ps4);
      out(`install outcome=${first.outcome} error="${first.error}" job ${jobLine(first.job)}`);
      out(`poll ${normalise(await target.pollText())}`);
      out(`status ${normalise(await target.statusText())}`);

      // Without a title in /api/upload/init the console uses what it can parse from the first megabyte.
      const untitled = [
        await buildPkg({ path: path.join(dir, 'ps4-untitled.pkg'), titleId: 'CUSA20004', title: 'Koi Garden Zen', version: '01.00', size: 3 * MiB + 77, fill: 'random' }),
        await buildPkg({ path: path.join(dir, 'ps5-untitled.pkg'), titleId: 'PPSA10004', title: 'Starfall Cartographer', size: 5 * MiB + 9, fill: 'random' }),
      ];
      for (const file of untitled) {
        const result = await uploader.install({ ...file, title: '' });
        out(`untitled ${file.titleId}: outcome=${result.outcome} state=${result.job?.state} prompt="${result.job?.prompt}"`);
        const poll = await target.poll();
        out(`  poll title_id=${poll.title_id} title_name="${poll.title_name}" content_id=${poll.content_id} kind=${poll.pkg_kind} status=${poll.status}`);
      }
      // Metadata from the uploader wins over the header, even when it is wrong.
      const addOn = await buildPkg({ path: path.join(dir, 'ps4-dlc.pkg'), titleId: 'CUSA20009', title: "Dead Man's Ledger", kind: 'dlc', size: 2 * MiB + 77, fill: 'random' });
      const lied = await uploader.install({ ...addOn, title: '', kind: 'base', contentId: '', version: '', appVersion: '' });
      const poll = await target.poll();
      out(`mislabelled add-on: outcome=${lied.outcome} prompt="${lied.job?.prompt}" poll kind=${poll.pkg_kind} title="${poll.title_name}" content_id=${poll.content_id}`);

      // Attach is refused when no destination has room; the job's error is then overwritten.
      const huge = 200 * 1024 * MiB;
      const [hugeId] = (await target.enqueue({ jobs: [job({ file_key: 'huge', title_id: 'PPSA10009', total_bytes: huge })] })).ids;
      await waitState(target, hugeId, 'preparing');
      const session = await target.open(hugeId, huge, OWNER, 'huge.pkg');
      const { ws, ready } = await authorisedSocket(target, session, 'huge.pkg', huge);
      out(`huge ready -> ${ready}`);
      ws.send({ op: 'seg', seg: 0 });
      ws.sendBinary(crypto.randomBytes(MiB));
      await ws.describe();
      out(`attach refused=${(await target.attach(hugeId, OWNER, `live:${session.sid}`)) !== 0}`);
      await sleep(400);
      const failed = (await target.queue()).jobs.find((entry) => entry.id === hugeId);
      out(`huge job state=${failed.state} error="${failed.error}" prompt="${failed.prompt}" upload active=${(await target.status()).active}`);
      ws.destroy();
    } finally {
      uploader.close();
    }
  },

  /** Every way an upload can be canceled. */
  async cancelPaths(target, out, dir) {
    const uploader = createReferenceUploader({ url: target.url, pollMs: 50, statusPollMs: 30, heartbeatMs: 500 });
    try {
      const small = await buildPkg({ path: path.join(dir, 'a.pkg'), titleId: 'CUSA20004', title: 'Koi Garden Zen', version: '01.00', size: 3 * MiB + 77, fill: 'random' });
      out(`first ${jobLine((await uploader.install(small)).job)}`);

      // Canceled while "preparing": the job is finalised from the installer's stale status.
      const [a] = (await target.enqueue({ jobs: [job({ file_key: 'a', title_id: 'PPSA10005' })] })).ids;
      await waitState(target, a, 'preparing');
      out(`cancel while preparing rc=${await target.cancel(a)}`);
      out(`  ${jobLine(await waitState(target, a, 'canceled'))}`);

      const [b] = (await target.enqueue({ jobs: [job({ file_key: 'b', title_id: 'PPSA10005' })] })).ids;
      await waitState(target, b, 'preparing');
      const session = await target.open(b, 3 * MiB, OWNER, 'b.pkg');
      const { ws, ready } = await authorisedSocket(target, session, 'b.pkg', 3 * MiB);
      out(`ready -> ${ready}`);
      out(`cancel while preparing, uploader connected rc=${await target.cancel(b)}`);
      out(`  socket -> ${await ws.describe(1500)}`);
      out(`  ${jobLine(await waitState(target, b, 'canceled'))} upload active=${(await target.status()).active}`);

      // POST /api/upload/cancel while "preparing" only drops the session.
      const [c] = (await target.enqueue({ jobs: [job({ file_key: 'c', title_id: 'PPSA10005' })] })).ids;
      await waitState(target, c, 'preparing');
      const second = await target.open(c, 3 * MiB, OWNER, 'c.pkg');
      out(`upload cancel: wrong owner rc=${await target.uploadCancel('z'.repeat(64), second.sid)}, owner rc=${await target.uploadCancel(OWNER, second.sid)}, again rc=${await target.uploadCancel(OWNER, second.sid)}`);
      out(`  ${jobLine((await target.queue()).jobs.find((entry) => entry.id === c))} upload active=${(await target.status()).active}`);
      await target.cancel(c);
      await waitState(target, c, 'canceled');

      // A large sparse file keeps the transfer going long enough to interrupt it.
      const big = await buildPkg({ path: path.join(dir, 'big.pkg'), titleId: 'PPSA10002', title: 'Hollow Tides', size: 6000 * MiB + 5 });
      const [d] = await uploader.enqueue([big]);
      let context;
      let running = uploader.upload(d, big, { onReady: (ctx) => { context = ctx; } });
      await waitState(target, d, 'installing');
      await waitProgress(target, d);
      out(`queue cancel while installing rc=${await target.cancel(d)}`);
      let ended = await waitState(target, d, 'canceled');
      out(`  job error="${ended.error}" prompt="${ended.prompt}" partial=${ended.downloaded_bytes > 0 && ended.downloaded_bytes < big.size} uploader=${(await running).outcome}`);
      out(`  poll status=${(await target.poll()).status} upload active=${(await target.status()).active}`);

      await target.retry(d);
      running = uploader.upload(d, big, { onReady: (ctx) => { context = ctx; } });
      await waitState(target, d, 'installing');
      await waitProgress(target, d);
      context.dropSocket();
      ended = await waitState(target, d, ['canceled', 'failed']);
      out(`uploader socket dropped while installing: job state=${ended.state} error="${ended.error}" prompt="${ended.prompt}" uploader=${(await running).outcome}`);

      await target.retry(d);
      running = uploader.upload(d, big, { onReady: (ctx) => { context = ctx; } });
      await waitState(target, d, 'installing');
      await waitProgress(target, d);
      out(`upload cancel while installing rc=${await target.uploadCancel(uploader.owner, context.sessionId)}`);
      ended = await waitState(target, d, ['canceled', 'failed']);
      out(`  job state=${ended.state} error="${ended.error}" prompt="${ended.prompt}" uploader=${(await running).outcome}`);
    } finally {
      uploader.close();
    }
  },

  /** The fixed timeouts: 90 s to attach, then 20 s without a heartbeat. Takes about two minutes per side. */
  async timeouts(target, out) {
    const beat = setInterval(() => target.heartbeat(OWNER).catch(() => {}), 3000);
    try {
      const [a, b] = (await target.enqueue({ jobs: [job({ file_key: 'a' }), job({ file_key: 'b', title_id: 'PPSA10002' })] })).ids;
      await waitState(target, a, 'preparing');
      let started = Date.now();
      const timedOut = await waitState(target, a, 'canceled', 110000);
      out(`never attached: after ~${Math.round((Date.now() - started) / 10000) * 10} s ${jobLine(timedOut)}`);
      await waitState(target, b, 'preparing');
      clearInterval(beat);
      started = Date.now();
      const stuck = await waitState(target, b, 'canceling', 40000);
      out(`heartbeats stopped: after ~${Math.round((Date.now() - started) / 10000) * 10} s ${jobLine(stuck)}`);
      await sleep(3000);
      const queue = await target.queue();
      out(`three seconds later: active=${queue.active_id} ${jobLine(queue.jobs.find((entry) => entry.id === b))}`);
      await target.heartbeat(OWNER);
      out(`after one heartbeat: ${jobLine(await waitState(target, b, 'canceled', 3000))}`);
    } finally {
      clearInterval(beat);
    }
  },
};

const SLOW = new Set(['timeouts']);

/** Per-scenario set-up of both sides. */
async function prepare(name, dir) {
  if (name === 'eligibility') {
    const { DatabaseSync } = await import('node:sqlite');
    const database = path.join(dir, 'app.db');
    const db = new DatabaseSync(database);
    db.exec('CREATE TABLE tbl_contentinfo(titleId TEXT, AppInfoJson TEXT, metaDataPath TEXT, installStatus INTEGER, contentStatus INTEGER, size INTEGER);');
    const insert = db.prepare('INSERT INTO tbl_contentinfo VALUES(?,?,?,?,?,?)');
    insert.run('PPSA90090', '{"field_list":[{"key":"CONTENT_VERSION","data":"07.000.003"}]}', '', 0, 0, 100);
    insert.run('CUSA90091', '{"field_list":[{"key":"APP_VER","data":"01.07"}]}', '', 0, 0, 100);
    db.close();
    return { upstream: { env: { PKG_APP_DB_PATH: database } }, mock: { mock: { installed: { PPSA90090: '07.000.003', CUSA90091: '01.07' } } } };
  }
  const slots = name === 'fullCache' ? 4 : 64;
  // The upstream side checks free space of its temp directory: neither side has room for 200 GiB.
  return { upstream: { slots }, mock: { slots, mock: { storage: { internal: { free: 10 * 1024 * MiB, total: 100 * 1024 * MiB } } } } };
}

/**
 * Run scenarios against upstream and the mock.
 * @param {object} [options]
 * @param {string[]} [options.only]  scenario names (default: all quick ones)
 * @param {boolean} [options.slow]   include the scenarios that wait for real timeouts
 * @returns {Promise<{skip: string} | {identical: boolean, scenarios: Array<{name: string, lines: string[], differences: Array<{line: number, upstream?: string, mock?: string}>}>}>}
 */
export async function runUpstreamDiff({ only = [], slow = false } = {}) {
  const harness = buildUpstreamHarness();
  if (harness.skip) return { skip: harness.skip };
  const names = Object.keys(scenarios).filter((name) => (only.length ? only.includes(name) : slow || !SLOW.has(name)));
  const report = [];
  for (const name of names) {
    const transcripts = {};
    for (const side of ['upstream', 'mock']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-shelf-diff-'));
      const lines = [];
      const options = await prepare(name, dir);
      const target = side === 'upstream' ? await UpstreamConsole.start(harness.bin, options.upstream) : await MockConsoleTarget.start(options.mock);
      try {
        await scenarios[name](target, (line) => lines.push(line), dir);
      } catch (error) {
        lines.push(`EXCEPTION ${error.message}`);
      } finally {
        await target.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
      transcripts[side] = lines;
    }
    const differences = [];
    const count = Math.max(transcripts.upstream.length, transcripts.mock.length);
    for (let i = 0; i < count; i++) {
      if (transcripts.upstream[i] !== transcripts.mock[i]) differences.push({ line: i, upstream: transcripts.upstream[i], mock: transcripts.mock[i] });
    }
    report.push({ name, lines: transcripts.upstream, differences });
  }
  return { identical: report.every((entry) => entry.differences.length === 0), scenarios: report };
}

async function main(argv) {
  const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
  const only = argv.filter((arg) => !arg.startsWith('--'));
  if (flags.has('--help')) {
    console.log(`Usage: node tools/lib/upstream-diff.mjs [--slow] [--verbose] [scenario ...]\nScenarios: ${Object.keys(scenarios).join(', ')}`);
    return;
  }
  const unknown = only.filter((name) => !scenarios[name]);
  if (unknown.length) throw new Error(`Unknown scenario ${unknown.join(', ')} (have: ${Object.keys(scenarios).join(', ')})`);
  const result = await runUpstreamDiff({ only, slow: flags.has('--slow') });
  if (result.skip) {
    console.log(`skipped: ${result.skip}`);
    return;
  }
  for (const scenario of result.scenarios) {
    console.log(`${scenario.differences.length ? 'DIFFERENT' : 'identical'}  ${scenario.name} (${scenario.lines.length} lines)`);
    if (flags.has('--verbose')) for (const line of scenario.lines) console.log(`    ${line}`);
    for (const difference of scenario.differences) {
      console.log(`  line ${difference.line + 1}\n    upstream: ${difference.upstream}\n    mock:     ${difference.mock}`);
    }
  }
  if (!result.identical) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`upstream-diff: ${error.message}`);
    process.exit(1);
  });
}
