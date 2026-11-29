// One direct installation to a console, using PKG Manager's Direct Install
// method. This is a server-side port of PKG Manager's browser uploader
// (frontend/src/hooks/useDirectUpload.js and useInstallQueue.js in
// itsPLK/ps5-pkg-manager, GPL-3.0): PKG Shelf plays the part of the browser tab
// and reads the package from its own disk instead of a File picked by the user.
//
//   1. POST /api/upload/check     eligibility (base installed, version, DLC...)
//   2. POST /api/queue            admit a browser-owned job, then heartbeat it
//   3. wait until the console queue selects the job (state "preparing")
//   4. POST /api/upload/init      open the RAM-backed live session
//   5. ws://console:18842         push 1 MiB segments, answer installer seeks
//   6. POST /api/queue/attach     start the installer once the header arrived
//   7. keep serving seeks until the queue reports the job's final state
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createSegmentSender } from './segmentSender.js';
import { UploadSocket } from './wsclient.js';
import { checkDetails } from '../consoles/registry.js';
import { MIN_PKG_MANAGER, tooOldMessage, versionAtLeast } from '../consoles/client.js';

export const SEGMENT_BYTES = 1024 * 1024;
// PKG Manager's page polls the queue once a second. So does this, except right
// after the job changes state, when a few quick looks keep short steps short.
const QUEUE_POLL_MS = 1000;
const QUEUE_POLL_EAGER_MS = 250;
const EAGER_WINDOW_MS = 4000;
const HEARTBEAT_MS = 3000;
const HEADER_POLL_MS = 2000;
const FAILED_STATES = new Set(['failed', 'blocked', 'canceled', 'aborted']);
const CANCEL_CONFIRM_MS = 20000;

class Canceled extends Error {
  constructor() { super('Canceled'); }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Same wording PKG Manager's queue view uses (frontend/src/utils/installQueue.js).
export function consolePrompt(job) {
  const prompt = String(job.prompt || '').trim();
  if (/^Finishing installation of /i.test(prompt)) return 'Finishing installation';
  if (/^(?:Installing(?: package)?(?: .+)?)(?:\.{3}|…)$/i.test(prompt)) return '';
  return prompt;
}

function waitForOpen(ws, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Cannot reach upload socket'));
      ws.close();
    }, timeoutMs);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('Cannot reach upload socket')); };
    ws.onclose = (event) => { clearTimeout(timer); reject(new Error(`Server closed connection (code ${event?.code})`)); };
  });
}

function waitForMessage(ws, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.onmessage = ws.onerror = ws.onclose = null;
      reject(new Error('Upload timed out waiting for server'));
    }, timeoutMs);
    ws.onmessage = (event) => {
      clearTimeout(timer);
      ws.onclose = null;
      try { resolve(JSON.parse(event.data)); } catch { reject(new Error('Bad server reply')); }
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('WebSocket error')); };
    ws.onclose = (event) => { clearTimeout(timer); reject(new Error(`Server closed connection (code ${event?.code})`)); };
  });
}

// The upload socket of one live session: pushes 1 MiB segments to the console's
// RAM window and answers the installer's seeks until it is stopped. Transport
// only; the caller decides when the install is over.
export class LiveUpload {
  #url;
  #file;
  #size;
  #filename;
  #owner;
  #sessionId;
  #onProgress;
  #onSegment;
  #onEnd;
  #acked = new Set();
  #ws = null;
  #sender = null;
  #watchdog = null;
  #stopped = false;
  #ended = false;

  constructor({ url, file, size, filename, owner, sessionId, resumeOffset = 0, onProgress = () => {}, onSegment = () => {}, onEnd = () => {} }) {
    this.#url = url;
    this.#file = file;
    this.#size = size;
    this.#filename = filename;
    this.#owner = owner;
    this.#sessionId = sessionId;
    this.#onProgress = onProgress;
    this.#onSegment = onSegment;
    this.#onEnd = onEnd;
    this.baseline = Math.ceil(resumeOffset / SEGMENT_BYTES);
    for (let segment = 0; segment < this.baseline; segment++) this.#acked.add(segment);
  }

  // Bytes the console has acknowledged at least once (resends do not count twice).
  get sentBytes() {
    return Math.min(this.#size, this.#acked.size * SEGMENT_BYTES);
  }

  #end(error) {
    if (this.#stopped || this.#ended) return;
    this.#ended = true;
    this.#onEnd(error instanceof Error ? error : new Error(String(error)));
  }

  // Resolves once the session is confirmed and the first segments are on their way.
  async start() {
    const size = this.#size;
    const ws = new UploadSocket(this.#url);
    this.#ws = ws;
    await waitForOpen(ws, 15000);
    // Confirm over the socket (idempotent: same file + total resumes).
    ws.send(JSON.stringify({ op: 'init', filename: this.#filename, total: size, owner: this.#owner, session_id: this.#sessionId }));
    const ready = await waitForMessage(ws, 30000);
    if (ready.op === 'error') throw new Error(ready.error || 'Server refused upload');
    if (ready.op !== 'ready') throw new Error('Bad server reply to init');
    if (this.#stopped) return;

    const totalSegments = Math.max(1, Math.ceil(size / SEGMENT_BYTES));
    const demandMode = Number.isInteger(ready.demand_window) && ready.demand_window > 0;
    const halted = () => this.#stopped || this.#ended;
    let lastActivityAt = Date.now();

    const sender = createSegmentSender({
      totalSegments,
      startSegment: this.baseline,
      maxInFlight: ready.upload_window === 2 ? 2 : 1,
      demandWindow: Number.isInteger(ready.demand_window) ? Math.min(8, Math.max(0, ready.demand_window)) : 0,
      acknowledged: this.#acked,
      onStats: (stats) => {
        if (ready.upload_window === 2 && ws.readyState === UploadSocket.OPEN) {
          try { ws.send(JSON.stringify({ op: 'sender_stats', ...stats })); } catch (error) { this.#end(error); }
        }
      },
      readSegment: async (segment) => {
        const length = Math.min(SEGMENT_BYTES, size - segment * SEGMENT_BYTES);
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await this.#file.read(buffer, 0, length, segment * SEGMENT_BYTES);
        if (bytesRead !== length) throw new Error('Package file is shorter than expected');
        return buffer;
      },
      sendSegment: (segment, buffer) => {
        ws.send(JSON.stringify({ op: 'seg', seg: segment }));
        ws.send(buffer);
      },
      shouldStop: halted,
      onError: (error) => this.#end(error),
    });
    this.#sender = sender;

    ws.onmessage = (event) => {
      if (typeof event.data !== 'string' || halted()) return;
      lastActivityAt = Date.now();
      let message = null;
      try { message = JSON.parse(event.data); } catch {}
      if (!message || typeof message.op !== 'string') {
        this.#end(new Error('Bad server reply'));
        return;
      }
      if (message.op === 'ack' && typeof message.seg === 'number') {
        if (!this.#acked.has(message.seg)) {
          this.#acked.add(message.seg);
          this.#onProgress(this.sentBytes);
        }
        sender.ack(message.seg);
        this.#onSegment(message.seg);
      } else if (message.op === 'busy' && typeof message.seg === 'number') {
        sender.busy(message.seg);
      } else if (message.op === 'seek' && typeof message.seg === 'number') {
        sender.request(message.seg);
      } else if (message.op === 'pong' || message.op === 'complete') {
        // Heartbeat reply / byte-complete notice. The install queue decides the outcome.
      } else if (message.op === 'error') {
        this.#end(new Error(message.error || 'Server rejected chunk'));
      } else {
        this.#end(new Error('Bad server reply'));
      }
    };
    ws.onerror = () => this.#end(new Error('WebSocket error'));
    ws.onclose = (event) => this.#end(new Error(`Server closed connection (code ${event?.code})`));

    // A silent socket (no TCP close, e.g. dropped Wi-Fi) must not hang forever.
    // Demand mode pings through installer pauses; pending work needs a reply within 60 s.
    this.#watchdog = setInterval(() => {
      if (halted()) return;
      const idle = Date.now() - lastActivityAt;
      if (demandMode && idle > 15000 && ws.readyState === UploadSocket.OPEN) {
        try { ws.send(JSON.stringify({ op: 'ping' })); } catch (error) { this.#end(error); }
      }
      if ((demandMode || sender.hasPending()) && idle > 60000) this.#end(new Error('Upload stalled: no server reply for 60s'));
    }, 5000);

    await sender.pump();
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#watchdog);
    this.#sender?.stop();
    const ws = this.#ws;
    if (ws) {
      ws.onmessage = ws.onerror = ws.onclose = null;
      try { ws.close(); } catch {}
    }
  }
}

export class DirectInstall {
  #client;
  #pkg;
  #icon;
  #onUpdate;
  #owner = crypto.randomBytes(32).toString('hex');
  #fileKey;
  #file = null;
  #size = 0;
  #canceled = false;
  #finished = false;
  #heartbeat = null;
  #headerTimer = null;
  #live = null;
  #uploadStarted = false;
  #transportError = null;
  #installCalled = false;
  #headerBusy = false;
  #wake = null;

  // Live view of the install, replaced on every change.
  state = {
    phase: 'checking',        // checking | waiting | preparing | installing | canceling
    consoleJobId: 0,
    consoleState: '',
    sessionId: '',
    queueAhead: 0,
    sentBytes: 0,
    downloadedBytes: 0,
    progress: 0,
    prompt: '',
  };

  constructor({ client, pkg, icon = null, onUpdate = () => {} }) {
    this.#client = client;
    this.#pkg = pkg;
    this.#icon = icon;
    this.#onUpdate = onUpdate;
    this.#fileKey = crypto.createHash('sha256').update(`${pkg.path}|${pkg.file_size}|${pkg.mtime}`).digest('hex');
  }

  get owner() { return this.#owner; }

  #set(patch) {
    this.state = { ...this.state, ...patch };
    this.#onUpdate(this.state);
  }

  #interrupt() {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  // Sleeps between queue polls; a cancel or a transport failure cuts it short.
  #pause(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.#wake = null; resolve(); }, ms);
      this.#wake = () => { clearTimeout(timer); resolve(); };
    });
  }

  async run() {
    let outcome = 'failed';
    let error = '';
    try {
      await this.#admit();
      await this.#follow();
      outcome = 'completed';
    } catch (failure) {
      if (this.#canceled || failure instanceof Canceled) outcome = 'canceled';
      else error = failure.message || 'Installation failed';
    }
    await this.#cleanup(outcome);
    return { outcome, error };
  }

  cancel() {
    if (this.#canceled || this.#finished) return;
    this.#canceled = true;
    this.#set({ phase: 'canceling' });
    this.#interrupt();
  }

  async #admit() {
    const pkg = this.#pkg;
    this.#file = await fs.promises.open(pkg.path, 'r').catch((error) => {
      throw new Error(error.code === 'ENOENT' ? 'Package file is missing. Rescan the library.' : `Cannot read package: ${error.message}`);
    });
    this.#size = (await this.#file.stat()).size;
    if (this.#size !== pkg.file_size) throw new Error('Package file changed on disk. Rescan the library and try again.');
    if (!this.#size) throw new Error('Package file is empty');

    const version = await this.#client.version();
    if (!versionAtLeast(version, MIN_PKG_MANAGER)) throw new Error(tooOldMessage(version));
    if (this.#canceled) throw new Canceled();
    const details = checkDetails(pkg);
    const eligibility = await this.#client.check(details);
    if (this.#canceled) throw new Canceled();
    if (eligibility.can_install === false) {
      throw new Error(eligibility.install_disabled_reason || 'The console refused this package');
    }
    const admitted = await this.#client.enqueue([{
      owner: this.#owner,
      file_key: this.#fileKey,
      title_id: details.title_id,
      title_name: details.title_name,
      content_id: details.content_id,
      kind: details.pkg_type,
      version: details.app_version,
      total_bytes: this.#size,
    }]);
    const id = Number(admitted.ids?.[0]);
    if (!id) throw new Error('The console did not accept the install job');
    this.#set({ phase: 'waiting', consoleJobId: id, consoleState: 'queued' });
    // Browser-owned jobs are dropped by the console after 20 s of silence.
    this.#heartbeat = setInterval(() => { this.#client.heartbeat(this.#owner).catch(() => {}); }, HEARTBEAT_MS);
  }

  // Follows the console queue until this job reaches a final state.
  async #follow() {
    let failures = 0;
    let transportGrace = 0;
    let lastState = '';
    let changedAt = Date.now();
    for (;;) {
      if (this.#canceled) throw new Canceled();
      let queue = null;
      try {
        queue = await this.#client.queue();
        failures = 0;
      } catch (error) {
        if (++failures >= 20) throw new Error(`Lost contact with the console: ${error.message}`);
      }
      if (this.#canceled) throw new Canceled();
      if (queue) {
        const jobs = Array.isArray(queue.jobs) ? queue.jobs : [];
        const job = jobs.find((entry) => entry.id === this.state.consoleJobId);
        if (!job) throw new Error('The console no longer lists this install. It may have been restarted.');
        if (job.state === 'completed' || job.state === 'submitted') {
          this.#set({ consoleState: job.state, progress: 100, downloadedBytes: this.#size, sentBytes: this.#size, prompt: consolePrompt(job) });
          return;
        }
        if (FAILED_STATES.has(job.state)) {
          const reason = job.error && job.error.toLowerCase() !== job.state ? job.error : '';
          throw new Error(reason || this.#transportError?.message || `The console reported the install as ${job.state}`);
        }
        if (job.state !== lastState) {
          lastState = job.state;
          changedAt = Date.now();
        }
        const phase = job.state === 'installing' ? 'installing' : job.state === 'preparing' ? 'preparing' : job.state === 'canceling' ? 'canceling' : 'waiting';
        this.#set({
          phase,
          consoleState: job.state,
          queueAhead: jobs.filter((entry) => entry.order < job.order && ['queued', 'checking', 'preparing', 'installing', 'canceling'].includes(entry.state)).length,
          progress: Math.max(0, Math.min(100, Number(job.progress) || 0)),
          downloadedBytes: Math.max(0, Number(job.downloaded_bytes) || 0),
          prompt: consolePrompt(job),
        });
        if (job.state === 'preparing' && queue.active_id === job.id && !this.#uploadStarted) {
          this.#uploadStarted = true;
          this.#upload().catch((error) => this.#transportEnd(error));
        }
      }
      // The installer's cleanup can close the live session just before the
      // queue shows the outcome, so give the job a moment to settle first.
      if (this.#transportError && ++transportGrace > 10) throw this.#transportError;
      const eager = Date.now() - changedAt < EAGER_WINDOW_MS;
      await this.#pause(this.#transportError ? 200 : eager ? QUEUE_POLL_EAGER_MS : QUEUE_POLL_MS);
    }
  }

  #transportEnd(error) {
    if (this.#finished || this.#transportError) return;
    this.#transportError = error instanceof Error ? error : new Error(String(error));
    this.#interrupt();
  }

  async #upload() {
    const pkg = this.#pkg;
    const size = this.#size;
    const details = { ...checkDetails(pkg), sdk_version: pkg.sdk_version || 0, icon_offset: pkg.icon_offset || 0, icon_size: pkg.icon_size || 0 };
    const init = await this.#client.uploadInit({ filename: pkg.filename, total: size, owner: this.#owner, session_id: '', ...details, queue_id: this.state.consoleJobId });
    const sid = init.session_id || '';
    if (this.#canceled || this.#finished) {
      if (sid) await this.#client.uploadCancel(this.#owner, sid).catch(() => {});
      return;
    }
    const live = new LiveUpload({
      url: this.#client.uploadSocketUrl(init.ws_port),
      file: this.#file,
      size,
      filename: pkg.filename,
      owner: this.#owner,
      sessionId: sid,
      resumeOffset: init.offset || 0,
      onProgress: (sentBytes) => this.#set({ sentBytes }),
      // The header lives in segment 0: start the installer without waiting for the next poll.
      onSegment: (segment) => { if (segment === 0 && sid) void this.#checkHeader(sid); },
      onEnd: (error) => this.#transportEnd(error),
    });
    this.#live = live;
    this.#set({ sessionId: sid, sentBytes: live.sentBytes });
    if (sid && this.#icon) await this.#client.uploadIcon(this.#owner, sid, this.#icon).catch(() => {});
    if (this.#canceled || this.#finished) return;
    if (sid) this.#pollHeader(sid);
    await live.start();
  }

  #pollHeader(sid) {
    clearInterval(this.#headerTimer);
    this.#headerTimer = setInterval(() => this.#checkHeader(sid), HEADER_POLL_MS);
    void this.#checkHeader(sid);
  }

  // Starts the installer as soon as the console has parsed the package header.
  async #checkHeader(sid) {
    if (this.#headerBusy || this.#installCalled || this.#finished || this.#canceled) return;
    this.#headerBusy = true;
    try {
      const status = await this.#client.uploadStatus();
      if (this.#finished || this.#canceled || this.#installCalled) return;
      if (!status.active || (status.session_id && status.session_id !== sid)) {
        clearInterval(this.#headerTimer);
        this.#transportEnd(new Error('The console dropped this upload before installing it. Try it again.'));
        return;
      }
      if (!status.header_ready) return;
      clearInterval(this.#headerTimer);
      this.#installCalled = true;
      try {
        const current = await this.#client.poll().catch(() => null);
        if (!(current?.is_installing && current.pkg_path === `live:${sid}`)) {
          await this.#client.attach(this.state.consoleJobId, this.#owner, `live:${sid}`);
        }
      } catch (error) {
        this.#transportEnd(new Error(error.message || 'Could not start installation'));
      }
    } catch {
      // Status polls are best effort; the next tick retries.
    } finally {
      this.#headerBusy = false;
    }
  }

  async #cleanup(outcome) {
    this.#finished = true;
    clearInterval(this.#heartbeat);
    clearInterval(this.#headerTimer);
    const { consoleJobId, sessionId } = this.state;
    if (outcome !== 'completed') {
      // Release the console's queue slot and RAM session right away.
      await Promise.allSettled([
        consoleJobId ? this.#client.cancelJob(consoleJobId) : null,
        sessionId ? this.#client.uploadCancel(this.#owner, sessionId) : null,
      ]);
    }
    this.#live?.stop();
    await this.#file?.close().catch(() => {});
    if (outcome === 'canceled' && consoleJobId) await this.#awaitRelease(consoleJobId);
  }

  // A canceled install is only over once the console has stopped its installer.
  // Until then the job stays "canceling", like in PKG Manager's own queue view.
  async #awaitRelease(consoleJobId) {
    const deadline = Date.now() + CANCEL_CONFIRM_MS;
    while (Date.now() < deadline) {
      let queue;
      try { queue = await this.#client.queue(); } catch { return; }
      const job = (Array.isArray(queue.jobs) ? queue.jobs : []).find((entry) => entry.id === consoleJobId);
      if (!job || !['checking', 'preparing', 'installing', 'canceling'].includes(job.state)) return;
      await sleep(400);
    }
  }
}
