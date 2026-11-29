// SPDX-License-Identifier: GPL-3.0-or-later
//
// Reference Direct Install uploader: the browser side of PKG Manager 1.5.1,
// reduced to what a test needs. It follows the upstream web UI step by step
// (frontend/src/hooks/useDirectUpload.js, useInstallQueue.js and
// utils/segmentSender.js in https://github.com/itsPLK/ps5-pkg-manager, commit
// 914311f, GPL-3.0; createSegmentSender below is a near-verbatim port):
//
//   enqueue -> heartbeat -> wait "preparing" -> POST /api/upload/init
//   -> WebSocket init/ready -> segments with ack / busy / seek handling
//   -> GET /api/upload/status until header_ready -> POST /api/queue/attach
//   -> keep serving seeks and pinging until the job is terminal.
//
// It is a test instrument for tools/mock-console.mjs, not the application's
// uploader (that one lives under server/installs/).

import fs from 'node:fs/promises';
import crypto from 'node:crypto';

const SEG = 1024 * 1024;
const TERMINAL = new Set(['completed', 'submitted', 'failed', 'canceled', 'aborted']);

/** Bounded uploads with file read-ahead. Explicit seeks always take priority. */
export function createSegmentSender({ totalSegments, startSegment = 0, acknowledged, demandWindow = 0,
  maxInFlight = 1, readSegment, sendSegment, onError, shouldStop = () => false, retryDelayMs = 50 }) {
  const demands = new Set();
  const ahead = new Set();
  const flights = new Map();
  const retries = new Map();
  const limit = Math.min(2, Math.max(1, maxInFlight));
  if (demandWindow > 0 && totalSegments > 0) demands.add(0);
  let baseline = startSegment;
  let prepared = null;
  let pumping = false;
  let stopped = false;
  const stats = { sent: 0, acked: 0, busy: 0, seeks: 0 };

  const inactive = () => stopped || shouldStop();
  const nextSegment = () => {
    for (const segment of demands) {
      if (!flights.has(segment) && !retries.get(segment)?.timer) return segment;
    }
    // A rejected speculative upload must not allow the baseline to race on.
    if (retries.size) return -1;
    if (demandWindow > 0) {
      for (const segment of ahead) {
        if (!acknowledged.has(segment) && !flights.has(segment)) return segment;
        ahead.delete(segment);
      }
      return -1;
    }
    while (baseline < totalSegments && (acknowledged.has(baseline) || flights.has(baseline))) baseline++;
    return baseline < totalSegments ? baseline : -1;
  };
  const prepare = (segment) => {
    if (!prepared || prepared.segment !== segment) {
      prepared = { segment, result: Promise.resolve().then(() => readSegment(segment))
        .then((buffer) => ({ buffer }), (error) => ({ error })) };
    }
    return prepared;
  };
  function stop() {
    stopped = true;
    for (const retry of retries.values()) if (retry.timer) clearTimeout(retry.timer);
    retries.clear();
    flights.clear();
    prepared = null;
    demands.clear();
    ahead.clear();
  }

  async function pump() {
    if (inactive() || pumping) return;
    pumping = true;
    try {
      while (!inactive() && flights.size < limit) {
        const segment = nextSegment();
        if (segment < 0) break;
        demands.delete(segment);
        ahead.delete(segment);
        if (segment === baseline) baseline++;
        const read = retries.get(segment)?.read || prepare(segment);
        retries.delete(segment);
        if (prepared === read) prepared = null;
        const flight = { read, sent: false };
        flights.set(segment, flight); // Also coalesce seeks during the file read.
        const result = await read.result;
        if (inactive()) return;
        if (result.error) throw result.error;
        flight.sent = true;
        stats.sent++;
        sendSegment(segment, result.buffer);
        // Keep a file read prepared even when both wire slots are occupied.
        const next = nextSegment();
        if (next >= 0) prepare(next);
      }
    } catch (error) {
      stop();
      onError(error);
    } finally {
      pumping = false;
    }
  }

  return {
    pump, stop, stats,
    hasPending: () => flights.size > 0 || retries.size > 0 || nextSegment() >= 0,
    request(segment) {
      if (inactive() || !Number.isInteger(segment) || segment < 0 || segment >= totalSegments) return;
      stats.seeks++;
      for (let s = segment + 1; s < Math.min(totalSegments, segment + demandWindow); s++) {
        if (!acknowledged.has(s) && !flights.has(s)) ahead.add(s);
      }
      while (ahead.size > demandWindow * 2) ahead.delete(ahead.values().next().value);
      if (!flights.has(segment)) demands.add(segment);
      void pump();
    },
    ack(segment) {
      const flight = flights.get(segment);
      if (inactive() || !flight || !flight.sent) return;
      stats.acked++;
      acknowledged.add(segment);
      demands.delete(segment);
      flights.delete(segment);
      void pump();
    },
    busy(segment) {
      const flight = flights.get(segment);
      if (inactive() || !flight || !flight.sent) return;
      stats.busy++;
      flights.delete(segment);
      demands.add(segment);
      const retry = { read: flight.read, timer: null };
      retry.timer = setTimeout(() => {
        retry.timer = null;
        void pump();
      }, retryDelayMs);
      retries.set(segment, retry);
      // Other urgent seeks may proceed while this segment backs off.
      void pump();
    },
  };
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * @param {object} options
 * @param {string} options.url          console base URL, e.g. http://127.0.0.1:8844
 * @param {string} [options.owner]      private per-uploader token (64 hex chars by default)
 * @param {number} [options.heartbeatMs=3000]
 * @param {number} [options.pollMs=1000]        queue poll interval
 * @param {number} [options.statusPollMs=2000]  /api/upload/status poll interval
 * @param {number} [options.pingAfterMs=15000]  send {"op":"ping"} after this much socket silence (0 = never)
 */
export function createReferenceUploader({ url, owner = crypto.randomBytes(32).toString('hex'), heartbeatMs = 3000,
  pollMs = 1000, statusPollMs = 2000, pingAfterMs = 15000 }) {
  let heartbeat = null;

  async function request(pathname, body, headers) {
    const init = body === undefined ? {} : {
      method: 'POST',
      headers: headers || { 'Content-Type': 'application/json' },
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    };
    const response = await fetch(url + pathname, init);
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    return { status: response.status, ok: response.ok, data };
  }

  async function queueCall(pathname, body) {
    const { ok, data } = await request(`/api/queue${pathname}`, body);
    if (!ok || data.success === false) throw new Error(data.error || 'Queue request failed');
    return data;
  }

  const api = {
    owner,
    sourceId: owner.slice(0, 16),
    request,
    getQueue: () => queueCall(''),
    cancelJob: (id) => queueCall('/cancel', { id }),
    retryJob: (id) => queueCall('/retry', { id }),
    clearFinished: () => queueCall('/clear', {}),
    disconnect: () => queueCall('/disconnect', { owner }),
    sendHeartbeat: () => queueCall('/heartbeat', { owner }),
    check: (details) => request('/api/upload/check', details),

    startHeartbeat() {
      if (!heartbeat) heartbeat = setInterval(() => api.sendHeartbeat().catch(() => {}), heartbeatMs);
    },
    stopHeartbeat() {
      clearInterval(heartbeat);
      heartbeat = null;
    },

    /** Admit files to the console queue. `files` are fixture descriptors ({path,size,titleId,...}). */
    async enqueue(files) {
      const jobs = files.map((file) => ({
        owner, file_key: fileKey(file), title_id: file.titleId, title_name: file.title,
        content_id: file.contentId, kind: file.kind, version: file.appVersion ?? file.version, total_bytes: file.size,
      }));
      const data = await queueCall('', { jobs });
      api.startHeartbeat();
      return data.ids;
    },

    async findJob(id) {
      const queue = await api.getQueue();
      return { queue, job: queue.jobs.find((entry) => entry.id === id) || null };
    },

    async waitFor(id, states, timeoutMs = 30000) {
      const wanted = new Set([].concat(states));
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const { job } = await api.findJob(id);
        if (job && wanted.has(job.state)) return job;
        if (!job && wanted.has('cleared')) return null;
        if (Date.now() > deadline) throw new Error(`job ${id} did not reach ${[...wanted]} (now ${job ? job.state : 'missing'})`);
        await sleep(Math.min(pollMs, 100));
      }
    },

    /**
     * Wait for the job's turn and stream the file, like useDirectUpload.upload().
     * Resolves { outcome: 'complete' | 'failed' | 'canceled', error, job, sessionId, stats }.
     * `hooks` lets a test misbehave on purpose: onReady(ctx), onAck(seg, ctx), onSeek(seg, ctx), ping (false = never).
     */
    async upload(id, file, hooks = {}) {
      const stats = { sent: 0, acked: 0, busy: 0, seeks: 0, pings: 0, pongs: 0, errors: [] };
      // useInstallQueue: start only when this job is the selected one and "preparing".
      for (;;) {
        const { queue, job } = await api.findJob(id);
        if (!job || TERMINAL.has(job.state) || job.state === 'blocked') {
          return { outcome: 'failed', error: job?.error || 'Job is no longer available', job, sessionId: '', stats };
        }
        if (queue.active_id === id && job.state === 'preparing') break;
        await sleep(Math.min(pollMs, 100));
      }

      const handle = await fs.open(file.path, 'r');
      const total = file.size;
      const nsegs = Math.max(1, Math.ceil(total / SEG));
      const acked = new Set();
      let ws = null;
      let sender = null;
      let done = false;
      let transportEnded = false;
      let sessionId = '';
      let statusTimer = null;
      let finishTimer = null;
      let watchdog = null;
      let lastActivity = Date.now();
      let settle;
      const completion = new Promise((resolve) => { settle = resolve; });
      const finish = (outcome, error, job) => {
        if (done) return;
        done = true;
        settle({ outcome, error: error || '', job });
      };
      const ctx = {
        get ws() { return ws; },
        get sessionId() { return sessionId; },
        acked, stats, owner,
        /** Close the socket without telling the console anything else. */
        dropSocket: () => { try { ws?.close(); } catch { /* already gone */ } },
      };

      // Installer cleanup can close the RAM session before the next queue poll:
      // check this job's outcome before treating a transport end as a failure.
      const transportEnd = async (error) => {
        transportEnded = true;
        if (done) return;
        stats.errors.push(error.message);
        for (let n = 0; n < 10 && !done; n++) {
          try {
            const { job } = await api.findJob(id);
            if (job?.state === 'completed') return finish('complete', '', job);
            if (!job || ['failed', 'canceled', 'blocked', 'aborted'].includes(job.state)) {
              return finish(job?.state === 'canceled' ? 'canceled' : 'failed', job?.error || error.message, job);
            }
          } catch { /* a real disconnection eventually aborts this job */ }
          await sleep(200);
        }
        return finish('failed', error.message, null);
      };

      try {
        const init = await request('/api/upload/init', {
          filename: file.fileName || file.path.split('/').pop(), total, owner, session_id: '',
          title_name: file.title, title_id: file.titleId, app_version: file.appVersion ?? file.version,
          pkg_type: file.kind, content_id: file.contentId, queue_id: id,
        });
        if (!init.ok || !init.data.success) throw new Error(init.data.error || `Init failed: ${init.status}`);
        sessionId = init.data.session_id;
        const baseline = Math.ceil((init.data.offset || 0) / SEG);
        for (let s = 0; s < baseline; s++) acked.add(s);
        if (file.iconBytes) {
          await request('/api/upload/icon', file.iconBytes, { 'Content-Type': 'image/png', 'X-Direct-Owner': owner, 'X-Direct-Session': sessionId });
        }

        // pollHeader(): attach as soon as the console has segment 0.
        let attachCalled = false;
        let statusBusy = false;
        const statusTick = async () => {
          if (statusBusy || done) return;
          statusBusy = true;
          try {
            const st = (await request('/api/upload/status')).data;
            if (done) return;
            if (!st.active || (st.session_id && st.session_id !== sessionId)) {
              clearInterval(statusTimer);
              stats.errors.push('The console dropped this upload before installing it. Try it again.');
              ctx.dropSocket();
              return;
            }
            if (st.header_ready && !attachCalled) {
              attachCalled = true;
              clearInterval(statusTimer);
              const current = (await request('/api/poll')).data;
              if (!(current.is_installing && current.pkg_path === `live:${sessionId}`) && hooks.attach !== false) {
                const attached = await request('/api/queue/attach', { id, owner, path: `live:${sessionId}` });
                if (!attached.ok) {
                  stats.errors.push(attached.data.error || 'Could not start installation');
                  await request('/api/upload/cancel', { owner, session_id: sessionId });
                  ctx.dropSocket();
                }
              }
            }
          } catch { /* next tick retries */ } finally {
            statusBusy = false;
          }
        };
        statusTimer = setInterval(statusTick, statusPollMs);
        statusTick();

        const wsUrl = `${url.replace(/^http/, 'ws').replace(/:\d+$/, '')}:${init.data.ws_port || 18842}/ws/upload`;
        ws = new WebSocket(wsUrl);
        await new Promise((resolve, reject) => {
          ws.onopen = resolve;
          ws.onerror = () => reject(new Error('Cannot reach upload socket'));
          ws.onclose = (ev) => reject(new Error(`Server closed connection (code ${ev.code})`));
        });
        const ready = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Upload timed out waiting for server')), 30000);
          ws.onmessage = (ev) => { clearTimeout(timer); resolve(JSON.parse(ev.data)); };
          ws.onclose = (ev) => { clearTimeout(timer); reject(new Error(`Server closed connection (code ${ev.code})`)); };
          ws.send(JSON.stringify({ op: 'init', filename: file.fileName || file.path.split('/').pop(), total, owner, session_id: sessionId }));
        });
        if (ready.op === 'error') throw new Error(ready.error || 'Server refused upload');
        if (ready.op !== 'ready') throw new Error('Bad server reply to init');
        ctx.ready = ready;

        const demandMode = Number.isInteger(ready.demand_window) && ready.demand_window > 0;
        sender = createSegmentSender({
          totalSegments: nsegs,
          startSegment: baseline,
          maxInFlight: ready.upload_window === 2 ? 2 : 1,
          demandWindow: Number.isInteger(ready.demand_window) ? Math.min(8, Math.max(0, ready.demand_window)) : 0,
          acknowledged: acked,
          readSegment: async (segment) => {
            const length = Math.min(SEG, total - segment * SEG);
            const buffer = Buffer.allocUnsafe(length);
            const { bytesRead } = await handle.read(buffer, 0, length, segment * SEG);
            if (bytesRead !== length) throw new Error(`Short read of segment ${segment}`);
            return buffer;
          },
          sendSegment: (segment, buffer) => {
            ws.send(JSON.stringify({ op: 'seg', seg: segment }));
            ws.send(buffer);
          },
          shouldStop: () => done || transportEnded,
          onError: transportEnd,
        });
        ws.onmessage = (ev) => {
          if (typeof ev.data !== 'string' || done) return;
          lastActivity = Date.now();
          const msg = JSON.parse(ev.data);
          if (msg.op === 'ack') {
            sender.ack(msg.seg);
            hooks.onAck?.(msg.seg, ctx);
          } else if (msg.op === 'busy') {
            sender.busy(msg.seg);
          } else if (msg.op === 'seek') {
            hooks.onSeek?.(msg.seg, ctx);
            sender.request(msg.seg);
          } else if (msg.op === 'pong') {
            stats.pongs++;
          } else if (msg.op === 'error') {
            transportEnd(new Error(msg.error || 'Server rejected chunk'));
          }
        };
        ws.onerror = () => transportEnd(new Error('WebSocket error'));
        ws.onclose = (ev) => transportEnd(new Error(`Server closed connection (code ${ev.code})`));

        // Demand mode keeps the socket alive with a heartbeat while the installer is not asking for data.
        watchdog = setInterval(() => {
          if (done || !demandMode || hooks.ping === false || !(pingAfterMs > 0)) return;
          if (Date.now() - lastActivity > pingAfterMs && ws.readyState === WebSocket.OPEN) {
            stats.pings++;
            lastActivity = Date.now();
            ws.send(JSON.stringify({ op: 'ping' }));
          }
        }, Math.max(10, Math.min(5000, pingAfterMs / 3 || 5000)));

        // The job's own terminal state is the outcome, never the global installer status.
        finishTimer = setInterval(async () => {
          if (done) return;
          try {
            const { job } = await api.findJob(id);
            if (done) return;
            if (!job || ['failed', 'blocked', 'canceled', 'aborted'].includes(job.state)) {
              finish(job?.state === 'canceled' ? 'canceled' : 'failed', job?.error || 'Browser installation was canceled', job);
            } else if (job.state === 'completed') {
              finish('complete', '', job);
            }
          } catch { /* keep polling */ }
        }, Math.min(pollMs, 1000));

        hooks.onReady?.(ctx);
        await sender.pump();
        const result = await completion;
        Object.assign(stats, sender.stats, { pings: stats.pings, pongs: stats.pongs });
        // useInstallQueue: an upload that did not complete cancels its job.
        if (result.outcome !== 'complete' && hooks.cancelOnFailure !== false) await api.cancelJob(id).catch(() => {});
        return { ...result, sessionId, stats };
      } catch (error) {
        if (sender) Object.assign(stats, sender.stats, { pings: stats.pings, pongs: stats.pongs });
        if (hooks.cancelOnFailure !== false) await api.cancelJob(id).catch(() => {});
        const { job } = await api.findJob(id).catch(() => ({ job: null }));
        return { outcome: 'failed', error: error.message, job, sessionId, stats };
      } finally {
        done = true;
        sender?.stop();
        clearInterval(statusTimer);
        clearInterval(finishTimer);
        clearInterval(watchdog);
        try { ws?.close(); } catch { /* already closed */ }
        await handle.close();
      }
    },

    /** enqueue + upload for one file. */
    async install(file, hooks) {
      const [id] = await api.enqueue([file]);
      const result = await api.upload(id, file, hooks);
      return { id, ...result };
    },

    close() {
      api.stopHeartbeat();
    },
  };
  return api;
}

/** fileKey() of the upstream UI: name|size|mtime. Any stable opaque string works. */
export function fileKey(file) {
  return file.fileKey || [file.fileName || file.path.split('/').pop(), file.size, file.mtimeMs ?? 0].join('|');
}
