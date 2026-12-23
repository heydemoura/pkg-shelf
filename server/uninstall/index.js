// Uninstalling games. PKG Manager has no way to remove a game, so PKG Shelf
// sends its own small payload (uninstall.c, prebuilt as uninstall.elf) to the
// console's ELF loader, port 9021 by default, with the title ID written into
// it. The payload asks the system to uninstall the app, then its update and
// DLC, and prints result lines that come back on the same connection.
//
// The system answers 0 even for a title that isn't installed, so a 0 only
// means "accepted": the game counts as removed once PKG Manager stops
// reporting it as installed.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { HttpError } from '../http.js';
import { checkDetails, isSwitch } from '../consoles/registry.js';

const PAYLOAD = fs.readFileSync(new URL('./uninstall.elf', import.meta.url));
const MARKER = Buffer.from('PKGSHELF-UNINSTALL-TITLE:');
const PROTOCOL = 1;
const TITLE_ID = /^[A-Z]{4}\d{5}$/;
const CODES = ['user', 'init', 'app', 'patch', 'addcont'];
const HISTORY = 20;

const hex = (code) => `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;

// The payload with `titleId` written after its marker.
export function payloadFor(titleId) {
  if (!TITLE_ID.test(titleId)) throw new HttpError(400, 'Not a title ID');
  const elf = Buffer.from(PAYLOAD);
  const at = elf.indexOf(MARKER);
  if (at < 0 || elf.indexOf(MARKER, at + 1) >= 0) throw new Error('uninstall.elf must contain its title marker exactly once');
  elf.write(`${titleId}\0`, at + MARKER.length, 'latin1');
  return elf;
}

// The payload's "PKGSHELF ..." lines. Other output (system log lines the
// console mixes in) is ignored.
export function parseReport(text) {
  const report = { version: 0, title: '', error: '', done: false };
  for (const raw of text.split(/\r?\n/)) {
    const match = /^PKGSHELF (\w+)(?:[= ](\S+))?\s*$/.exec(raw.trim());
    if (!match) continue;
    const [, key, value = ''] = match;
    if (key === 'uninstall') report.version = Number(value) || 0;
    else if (key === 'done') report.done = true;
    else if (key === 'title') report.title = value;
    else if (key === 'error') report.error = value;
    else if (CODES.includes(key) && /^0x[0-9a-f]{1,8}$/i.test(value)) report[key] = Number.parseInt(value, 16) >>> 0;
  }
  return report;
}

// Sends an ELF to the console's loader and resolves with what the payload
// printed, once it exits and the loader closes the connection.
export function runPayload(host, port, elf, { timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => finish(new Error(`The uninstaller did not finish within ${Math.round(timeout / 1000)} s`)), timeout);
    // Sending and then closing our side is what PKG Manager does for its own
    // helper; without it the payload hung before main() on firmware 12.20.
    socket.on('connect', () => socket.end(elf));
    socket.on('data', (chunk) => {
      if (size > 256 * 1024) return;
      chunks.push(chunk);
      size += chunk.length;
    });
    socket.on('error', (error) => finish(error.code === 'ECONNREFUSED'
      ? new Error(`Nothing answers on port ${port}, the console's ELF loader. Load elfldr on the console.`)
      : new Error(`Cannot reach the console's ELF loader on port ${port} (${error.code || error.message})`)));
    socket.on('close', () => finish(null, Buffer.concat(chunks).toString('utf8')));
  });
}

// What went wrong, from the payload's report; '' when it accepted.
export function reportProblem(report, output) {
  const tail = output.trim().split('\n').slice(-2).join(' ').slice(0, 200);
  if (!report.version) return `The console's ELF loader did not run the uninstaller${tail ? `: ${tail}` : ''}`;
  if (report.version !== PROTOCOL) return `Unexpected uninstaller version ${report.version}`;
  if (report.error) return `The uninstaller stopped: ${report.error}`;
  if (report.init) return `The console's install service did not start (${hex(report.init)})`;
  if (report.app === undefined) return `The uninstaller stopped before removing anything${tail ? `: ${tail}` : ''}`;
  if (report.app) return `The console refused to uninstall the game (${hex(report.app)})`;
  return '';
}

export class Uninstaller extends EventEmitter {
  #consoles;
  #installs;
  #library;
  #jobs = []; // newest first
  #pollMs;
  #waitMs;
  #payloadTimeout;

  constructor({ consoles, installs, library, pollMs = 2000, waitMs = 5 * 60_000, payloadTimeout = 60_000 }) {
    super();
    this.#consoles = consoles;
    this.#installs = installs;
    this.#library = library;
    this.#pollMs = pollMs;
    this.#waitMs = waitMs;
    this.#payloadTimeout = payloadTimeout;
  }

  list() {
    return this.#jobs.map((job) => ({ ...job }));
  }

  running(consoleId) {
    return this.#jobs.some((job) => job.consoleId === consoleId && job.state === 'running');
  }

  // Starts removing a title from a console. Refuses anything that could clash
  // with an install or that PKG Shelf could not confirm afterwards.
  start(consoleId, titleId) {
    const entry = this.#consoles.get(consoleId);
    const title = String(titleId || '').toUpperCase();
    if (isSwitch(entry)) throw new HttpError(409, 'Games can only be deleted on the Switch itself');
    if (!TITLE_ID.test(title)) throw new HttpError(400, 'Not a title ID');
    if (!entry.status?.online) throw new HttpError(409, `${entry.name} is offline`);
    if (entry.status.supported === false) throw new HttpError(409, `${entry.name} needs a newer PKG Manager`);
    if (this.running(consoleId)) throw new HttpError(409, `${entry.name} is already uninstalling a game`);
    if (this.#installs.pending(consoleId) || entry.status.pending > 0) {
      throw new HttpError(409, `${entry.name} has installs queued or running. Wait for them to finish, or cancel them, first.`);
    }
    const packages = this.#library.all().filter((pkg) => pkg.title_id === title);
    const base = packages.find((pkg) => pkg.pkg_type === 'base');
    if (!base) throw new HttpError(409, 'Only games with a base package on the shelf can be uninstalled from here');

    const job = {
      id: crypto.randomBytes(6).toString('hex'),
      consoleId,
      console_name: entry.name,
      title_id: title,
      title_name: base.title_name || title,
      icon: base.icon || '',
      state: 'running',
      phase: 'Starting the uninstaller',
      error: '',
      codes: null,
      started_at: Date.now(),
      finished_at: 0,
    };
    this.#jobs.unshift(job);
    this.#jobs.length = Math.min(this.#jobs.length, HISTORY);
    this.emit('change');
    void this.#run(job, entry, base);
    return { ...job };
  }

  async #run(job, entry, base) {
    try {
      const output = await runPayload(entry.host, entry.loaderPort || 9021, payloadFor(job.title_id), { timeout: this.#payloadTimeout });
      const report = parseReport(output);
      const problem = reportProblem(report, output);
      if (problem) throw new Error(problem);
      job.codes = { app: report.app, patch: report.patch ?? null, addcont: report.addcont ?? null };
      this.#phase(job, 'Removing from the console');
      await this.#waitUntilGone(entry.id, base);
      job.state = 'completed';
    } catch (error) {
      job.state = 'failed';
      job.error = error.message || 'Uninstall failed';
    } finally {
      job.phase = '';
      job.finished_at = Date.now();
      // The installed badges of every package of this title.
      try { this.#consoles.refreshEligibility(entry.id, { titleId: job.title_id }); } catch {}
      this.emit('change');
    }
  }

  #phase(job, phase) {
    job.phase = phase;
    this.emit('change');
  }

  // PKG Manager is asked until it stops reporting the base as installed.
  async #waitUntilGone(consoleId, base) {
    const deadline = Date.now() + this.#waitMs;
    for (;;) {
      let answer = null;
      try {
        answer = await this.#consoles.client(consoleId).check(checkDetails(base));
      } catch {} // a missed check is retried
      if (answer && !answer.is_installed) return;
      if (Date.now() >= deadline) {
        throw new Error('The console accepted the request, but the game still shows as installed. It may still be deleting; check the console.');
      }
      await new Promise((resolve) => setTimeout(resolve, this.#pollMs));
    }
  }
}
