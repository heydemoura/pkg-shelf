// Install queue: one FIFO per console (a console installs one package at a time,
// different consoles run in parallel), persisted so history survives restarts.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../store.js';
import { HttpError } from '../http.js';
import { fits, isPs4, isSwitch, MISFIT } from '../consoles/registry.js';
import { DbiInstall, DbiSessions } from '../switch/dbi.js';
import { Ps4Copy } from '../ps4/goldhen.js';
import { DirectInstall } from './transfer.js';

const ACTIVE = new Set(['checking', 'waiting', 'preparing', 'installing', 'canceling']);
const PENDING = new Set(['queued', ...ACTIVE]);
const FINISHED = new Set(['completed', 'failed', 'canceled']);
const HISTORY_LIMIT = 200;
const RATE_WINDOW_MS = 8000;
const KIND_ORDER = { base: 0, update: 1, dlc: 2 };

export class InstallManager extends EventEmitter {
  #store;
  #library;
  #consoles;
  #running = new Map(); // consoleId -> { job, install, samples }
  #dbi = new DbiSessions();
  #emitTimer = null;
  #progressTimer = null;
  #stopped = false;
  #stopping = false;

  constructor({ dataDir, library, consoles }) {
    super();
    this.#library = library;
    this.#consoles = consoles;
    this.#store = new JsonStore(path.join(dataDir, 'installs.json'), { nextId: 1, jobs: [] });
    consoles.on('change', () => this.#dropOrphans());
  }

  get #jobs() { return this.#store.data.jobs; }

  start() {
    // Whatever was in flight when the service stopped cannot be resumed: the
    // console already dropped the session when our heartbeat went silent.
    for (const job of this.#jobs) {
      if (!ACTIVE.has(job.state)) continue;
      this.#releaseOnConsole(job);
      this.#finish(job, 'failed', 'Interrupted: PKG Shelf was restarted during this install');
    }
    this.#dropOrphans();
    for (const consoleId of new Set(this.#jobs.filter((job) => job.state === 'queued').map((job) => job.consoleId))) this.#pump(consoleId);
  }

  async stop() {
    this.#stopping = true;
    clearTimeout(this.#emitTimer);
    clearTimeout(this.#progressTimer);
    const active = [...this.#running.values()];
    for (const entry of active) {
      entry.cancelRequested = true;
      entry.install?.cancel();
    }
    let timer;
    await Promise.race([
      Promise.allSettled(active.map((entry) => entry.done)),
      new Promise((resolve) => { timer = setTimeout(resolve, 4000); }),
    ]);
    clearTimeout(timer);
    this.#dbi.closeAll();
    this.#stopped = true;
    this.#store.flushSync();
  }

  #releaseOnConsole(job) {
    if (!job.console_job_id || !this.#consoles.has(job.consoleId)) return;
    const client = this.#consoles.client(job.consoleId);
    client.cancelJob(job.console_job_id).catch(() => {});
    if (job.owner && job.session_id) client.uploadCancel(job.owner, job.session_id).catch(() => {});
  }

  #dropOrphans() {
    let changed = false;
    for (const job of this.#jobs) {
      if (this.#consoles.has(job.consoleId) || !PENDING.has(job.state)) continue;
      if (job.state === 'queued') this.#finish(job, 'canceled', 'Console was removed');
      else this.#cancelRunning(job);
      changed = true;
    }
    if (changed) this.#changed();
  }

  // ---- views ---------------------------------------------------------------
  #view(job, positions) {
    const { owner, session_id, ...visible } = job;
    return { ...visible, queue_position: positions.get(job.id) ?? null };
  }

  list() {
    const positions = new Map();
    const counters = new Map();
    for (const job of [...this.#jobs].sort((a, b) => a.order - b.order)) {
      if (job.state !== 'queued') continue;
      const next = (counters.get(job.consoleId) || 0) + 1;
      counters.set(job.consoleId, next);
      positions.set(job.id, next);
    }
    return this.#jobs.map((job) => this.#view(job, positions));
  }

  referencedIcons() {
    return new Set(this.#jobs.map((job) => job.icon).filter(Boolean));
  }

  // How many of a console's jobs are queued or running.
  pending(consoleId) {
    return this.#jobs.filter((job) => job.consoleId === consoleId && PENDING.has(job.state)).length;
  }

  // Whether a Switch (see DbiSessions) or PS4 is taking files from us right now.
  connected(consoleId) {
    const job = this.#running.get(consoleId)?.job;
    return this.#dbi.connected(consoleId) || Boolean(job?.copy && ACTIVE.has(job.state));
  }

  // Structural change (jobs added, removed or moved to another state): persist
  // and publish the whole list.
  #changed() {
    this.#store.touch(500);
    if (this.#emitTimer || this.#stopped) return;
    this.#emitTimer = setTimeout(() => {
      this.#emitTimer = null;
      this.emit('change');
    }, 150);
    this.#emitTimer.unref();
  }

  // Numbers of running installs move many times per second; publish them as a
  // compact patch instead of resending the list.
  #ticked() {
    if (this.#progressTimer || this.#stopped) return;
    this.#progressTimer = setTimeout(() => {
      this.#progressTimer = null;
      this.emit('progress', this.progress());
    }, 250);
    this.#progressTimer.unref();
  }

  progress() {
    return [...this.#running.values()].map(({ job }) => ({
      id: job.id, state: job.state, console_state: job.console_state, prompt: job.prompt, progress: job.progress,
      downloaded_bytes: job.downloaded_bytes, sent_bytes: job.sent_bytes, speed: job.speed, eta_seconds: job.eta_seconds, queue_ahead: job.queue_ahead,
    }));
  }

  // ---- commands ------------------------------------------------------------
  enqueue(consoleId, packageIds) {
    if (!this.#consoles.has(consoleId)) throw new HttpError(404, 'Console not found');
    if (!Array.isArray(packageIds) || !packageIds.length) throw new HttpError(400, 'Select at least one package');
    if (packageIds.length > 200) throw new HttpError(400, 'Too many packages in one request');
    const console_ = this.#consoles.get(consoleId);
    const selected = [];
    const skipped = [];
    for (const id of new Set(packageIds)) {
      const pkg = this.#library.get(String(id));
      if (!pkg) skipped.push({ id, reason: 'Package is no longer in the library' });
      else if (!fits(console_, pkg)) skipped.push({ id, reason: MISFIT[console_.type] });
      else if (pkg.is_multipart) skipped.push({ id, reason: 'Multi-part packages cannot be installed directly' });
      else if (this.#jobs.some((job) => job.consoleId === consoleId && job.package_id === pkg.id && PENDING.has(job.state))) skipped.push({ id, reason: 'Already queued for this console' });
      else selected.push(pkg);
    }
    // Keep the caller's order, except that a selected base goes before its own
    // update and DLC (same rule as PKG Manager's orderBrowserFiles).
    const ordered = [];
    for (const pkg of selected) {
      if (ordered.includes(pkg)) continue;
      if (pkg.pkg_type === 'update' || pkg.pkg_type === 'dlc') {
        const base = selected.find((other) => other.pkg_type === 'base' && other.title_id === pkg.title_id && !ordered.includes(other));
        if (base) ordered.push(base);
      }
      ordered.push(pkg);
    }
    const created = ordered.map((pkg) => {
      const id = this.#store.data.nextId++;
      const job = {
        id,
        order: id,
        consoleId,
        console_name: console_.name,
        console_host: console_.host,
        console_port: console_.port,
        package_id: pkg.id,
        path: pkg.path,
        filename: pkg.filename,
        title_id: pkg.title_id,
        title_name: pkg.title_name,
        content_id: pkg.content_id,
        kind: pkg.pkg_type,
        version: pkg.app_version,
        platform: pkg.platform,
        copy: isPs4(console_), // copied to the console, installed there by hand
        icon: pkg.icon,
        total_bytes: pkg.file_size,
        state: 'queued',
        console_state: '',
        prompt: '',
        error: '',
        progress: 0,
        downloaded_bytes: 0,
        sent_bytes: 0,
        speed: 0,
        eta_seconds: null,
        queue_ahead: 0,
        attempt: 1,
        console_job_id: 0,
        owner: '',
        session_id: '',
        created_at: Date.now(),
        started_at: 0,
        finished_at: 0,
      };
      this.#jobs.push(job);
      return job;
    });
    this.#changed();
    this.#pump(consoleId);
    const positions = new Map();
    return { jobs: created.map((job) => this.#view(job, positions)), skipped };
  }

  #cancelRunning(job) {
    const running = this.#running.get(job.consoleId);
    if (running?.job !== job) return;
    job.state = 'canceling';
    running.cancelRequested = true;
    running.install?.cancel();
  }

  #job(id) {
    const job = this.#jobs.find((entry) => entry.id === Number(id));
    if (!job) throw new HttpError(404, 'Install not found');
    return job;
  }

  cancel(id) {
    const job = this.#job(id);
    if (job.state === 'queued') {
      this.#finish(job, 'canceled', '');
    } else if (ACTIVE.has(job.state)) {
      this.#cancelRunning(job);
    } else {
      throw new HttpError(409, 'This install already finished');
    }
    this.#changed();
  }

  retry(id) {
    const job = this.#job(id);
    if (job.state !== 'failed' && job.state !== 'canceled') throw new HttpError(409, 'Only failed or canceled installs can be retried');
    if (!this.#consoles.has(job.consoleId)) throw new HttpError(409, `${job.console_name} is no longer registered`);
    const pkg = this.#library.get(job.package_id);
    if (!pkg) throw new HttpError(409, 'This package is no longer in the library');
    if (this.#jobs.some((other) => other !== job && other.consoleId === job.consoleId && other.package_id === job.package_id && PENDING.has(other.state))) {
      throw new HttpError(409, 'This package is already queued for the console');
    }
    const console_ = this.#consoles.get(job.consoleId);
    Object.assign(job, {
      order: this.#store.data.nextId++,
      console_name: console_.name, console_host: console_.host, console_port: console_.port,
      title_name: pkg.title_name, version: pkg.app_version, icon: pkg.icon, total_bytes: pkg.file_size, path: pkg.path, filename: pkg.filename,
      state: 'queued', console_state: '', prompt: '', error: '', progress: 0, downloaded_bytes: 0, sent_bytes: 0,
      speed: 0, eta_seconds: null, queue_ahead: 0, attempt: (job.attempt || 1) + 1, console_job_id: 0, owner: '', session_id: '',
      started_at: 0, finished_at: 0,
    });
    this.#changed();
    this.#pump(job.consoleId);
  }

  remove(id) {
    const job = this.#job(id);
    if (!FINISHED.has(job.state)) throw new HttpError(409, 'Cancel the install before removing it');
    this.#store.data.jobs = this.#jobs.filter((entry) => entry !== job);
    this.#changed();
  }

  clearFinished() {
    this.#store.data.jobs = this.#jobs.filter((job) => !FINISHED.has(job.state));
    this.#changed();
  }

  // ---- execution -----------------------------------------------------------
  #finish(job, state, error) {
    Object.assign(job, { state, error: error || '', finished_at: Date.now(), speed: 0, eta_seconds: null, owner: '', session_id: '' });
    if (state === 'completed') Object.assign(job, { progress: 100, sent_bytes: job.total_bytes, downloaded_bytes: job.total_bytes });
    // Bound the history; pending jobs are never trimmed.
    const finished = this.#jobs.filter((entry) => FINISHED.has(entry.state)).sort((a, b) => b.finished_at - a.finished_at);
    if (finished.length > HISTORY_LIMIT) {
      const drop = new Set(finished.slice(HISTORY_LIMIT));
      this.#store.data.jobs = this.#jobs.filter((entry) => !drop.has(entry));
    }
    this.#changed();
  }

  // Set by the app: true while a console must not start installs (it is
  // uninstalling a game). Queued jobs wait; call resume() afterwards.
  hold = () => false;

  resume(consoleId) {
    this.#pump(consoleId);
  }

  #pump(consoleId) {
    if (this.#stopped || this.#stopping || this.#running.has(consoleId) || this.hold(consoleId)) return;
    const job = this.#jobs.filter((entry) => entry.consoleId === consoleId && entry.state === 'queued').sort((a, b) => a.order - b.order)[0];
    if (!job) return;
    if (!this.#consoles.has(consoleId)) {
      this.#finish(job, 'canceled', 'Console was removed');
      return;
    }
    const pkg = this.#library.get(job.package_id);
    if (!pkg) {
      this.#finish(job, 'failed', 'This package is no longer in the library');
      queueMicrotask(() => this.#pump(consoleId));
      return;
    }
    const entry = { job, install: null, samples: [], done: null };
    this.#running.set(consoleId, entry);
    Object.assign(job, { state: 'checking', started_at: Date.now(), error: '', prompt: '' });
    this.#changed();
    entry.done = this.#execute(entry, pkg).finally(() => {
      this.#running.delete(consoleId);
      this.#changed();
      this.#pump(consoleId);
    });
  }

  async #execute(entry, pkg) {
    const { job } = entry;
    // Before anything is awaited: the console may be removed at any moment.
    const console_ = this.#consoles.get(job.consoleId);
    const client = this.#consoles.client(job.consoleId);
    const iconFile = pkg.icon ? this.#library.iconFile(pkg.icon) : null;
    const icon = iconFile ? await fs.promises.readFile(iconFile).catch(() => null) : null;
    const onUpdate = (state) => this.#progress(entry, state);
    const install = isSwitch(console_)
      ? new DbiInstall({ sessions: this.#dbi, console_, pkg, onUpdate })
      : isPs4(console_) ? new Ps4Copy({ console_, pkg, onUpdate })
      : new DirectInstall({ client, pkg, icon, onUpdate });
    entry.install = install;
    job.owner = install.owner;
    if (entry.cancelRequested) install.cancel();
    const result = await install.run();
    if (this.#stopping && result.outcome !== 'completed') this.#finish(job, 'failed', 'Interrupted: PKG Shelf was stopped during this install');
    else this.#finish(job, result.outcome, result.error);
    // Installed versions changed (or a failure may have left partial state):
    // ask the console again for this title.
    if (this.#consoles.has(job.consoleId)) {
      if (isSwitch(console_) && result.outcome === 'completed') this.#consoles.markInstalled(job.consoleId, pkg);
      if (result.file) this.#consoles.markCopied(job.consoleId, pkg, result.file);
      this.#consoles.refreshEligibility(job.consoleId, { titleId: job.title_id });
      void this.#consoles.refresh(job.consoleId);
    }
  }

  #progress(entry, state) {
    const { job, samples } = entry;
    const now = Date.now();
    const structural = job.state !== state.phase || job.console_job_id !== state.consoleJobId || job.session_id !== state.sessionId || job.prompt !== state.prompt;
    if (job.state !== 'canceling' || state.phase === 'canceling') job.state = state.phase;
    job.console_state = state.consoleState;
    job.console_job_id = state.consoleJobId;
    job.session_id = state.sessionId;
    job.queue_ahead = state.queueAhead;
    job.prompt = state.prompt;
    job.progress = state.progress;
    job.downloaded_bytes = state.downloadedBytes;
    job.sent_bytes = state.sentBytes;
    // Rolling throughput of uniquely acknowledged bytes; resent segments do not count.
    samples.push([now, state.sentBytes]);
    while (samples.length > 2 && samples[1][0] <= now - RATE_WINDOW_MS) samples.shift();
    const elapsed = now - samples[0][0];
    const moving = state.phase === 'installing' && state.sentBytes < job.total_bytes;
    job.speed = moving && elapsed >= 500 ? Math.max(0, (state.sentBytes - samples[0][1]) * 1000 / elapsed) : 0;
    // What is left is what the console has not written yet; it trails the bytes
    // handed over by the size of its RAM window.
    const written = state.downloadedBytes > 0 ? state.downloadedBytes : state.sentBytes;
    job.eta_seconds = job.speed > 0 ? Math.ceil(Math.max(0, job.total_bytes - written) / job.speed) : null;
    if (structural) this.#changed();
    else this.#ticked();
  }
}
