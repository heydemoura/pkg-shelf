// Installs to a Switch through DBI (https://github.com/rashevskyv/dbi): its
// "Run FTP server" mode installs any NSP, NSZ, XCI or XCZ uploaded to it while it
// is being received. The port is whatever the console was registered with.
//
// DBI's FTP server is meant for one session: it leaves FTP mode after a QUIT
// or when an install session ends. So packages queued together travel over one
// connection, the connection is dropped without QUIT, and when DBI is not
// listening an install waits for it to be opened on the console.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { FtpClient } from '../trophies/ftp.js';

export const DBI_PORT = 5000; // the default
export const OPEN_DBI = 'Open DBI on the Switch and choose "Run FTP server".';
const LINGER_MS = 3000; // how long a connection waits for the next package
const RETRY_MS = 4000;
const WAIT_MS = 10 * 60_000; // how long an install waits for DBI
const CHUNK = 1024 * 1024;

// Whether DBI listens: connects, reads the greeting and leaves.
export function probeDbi(host, port, { timeout = 4000 } = {}) {
  return new Promise((resolve) => {
    let text = '';
    const socket = net.connect({ host, port });
    const finish = (result) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ online: false, error: `The Switch did not answer in time. ${OPEN_DBI}` }), timeout);
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      text += chunk;
      if (/^220[ -]/.test(text)) finish({ online: true });
      else if (text.length >= 4) finish({ online: false, error: 'This address does not look like DBI\'s FTP server' });
    });
    socket.on('error', (error) => finish({
      online: false,
      error: error.code === 'ECONNREFUSED' ? `DBI is not listening. ${OPEN_DBI}`
        : error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN' ? 'Host name could not be resolved'
        : `The Switch is unreachable on the network. ${OPEN_DBI}`,
    }));
    socket.on('close', () => finish({ online: false, error: 'The connection was closed without a greeting' }));
  });
}

// Open connections, by console. A connection outlives its install by a moment
// so the next package of the queue can use it.
export class DbiSessions {
  #sessions = new Map(); // consoleId -> { client, address, timer }

  connected(consoleId) {
    return Boolean(this.#sessions.get(consoleId)?.client.connected);
  }

  async take(consoleId, host, port) {
    const address = `${host}:${port}`;
    const open = this.#sessions.get(consoleId);
    if (open) {
      clearTimeout(open.timer);
      if (open.address === address && open.client.connected && await open.client.ping().catch(() => false)) return open.client;
      this.drop(consoleId);
    }
    const client = new FtpClient({ timeout: 15000, hint: OPEN_DBI });
    this.#sessions.set(consoleId, { client, address, timer: null });
    try {
      await client.connect(host, port);
      return client;
    } catch (error) {
      this.drop(consoleId);
      throw error;
    }
  }

  // Done with a connection that still works.
  release(consoleId, lingerMs = LINGER_MS) {
    const open = this.#sessions.get(consoleId);
    if (!open) return;
    clearTimeout(open.timer);
    open.timer = setTimeout(() => this.drop(consoleId), lingerMs);
    open.timer.unref();
  }

  drop(consoleId) {
    const open = this.#sessions.get(consoleId);
    if (!open) return;
    clearTimeout(open.timer);
    this.#sessions.delete(consoleId);
    open.client.drop();
  }

  closeAll() {
    for (const consoleId of [...this.#sessions.keys()]) this.drop(consoleId);
  }
}

// The name DBI sees: plain ASCII (FTP commands are single lines, and the SD
// card's file system refuses some characters), keeping the extension it goes by.
export function uploadName(filename) {
  const extension = path.extname(filename).toLowerCase();
  const stem = path.basename(filename, path.extname(filename))
    .normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[’‘]/g, "'").replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7e]+/g, '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `${stem.slice(0, 160).trim() || 'package'}${extension}`;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// One package to one Switch. Same shape as DirectInstall (installs/transfer.js).
export class DbiInstall {
  owner = '';
  #sessions;
  #console;
  #pkg;
  #onUpdate;
  #waitMs;
  #retryMs;
  #canceled = false;
  #state = { phase: 'checking', consoleState: '', consoleJobId: 0, sessionId: '', queueAhead: 0, prompt: '', progress: 0, downloadedBytes: 0, sentBytes: 0 };

  constructor({ sessions, console_, pkg, onUpdate = () => {}, waitMs = WAIT_MS, retryMs = RETRY_MS }) {
    this.#sessions = sessions;
    this.#console = console_;
    this.#pkg = pkg;
    this.#onUpdate = onUpdate;
    this.#waitMs = waitMs;
    this.#retryMs = retryMs;
  }

  #update(patch) {
    Object.assign(this.#state, patch);
    this.#onUpdate({ ...this.#state });
  }

  cancel() {
    if (this.#canceled) return;
    this.#canceled = true;
    this.#update({ phase: 'canceling' });
    // DBI discards what an interrupted upload left behind.
    this.#sessions.drop(this.#console.id);
  }

  // Waits for DBI: opening it after pressing Install is the normal order.
  async #connect() {
    const { id, host, port } = this.#console;
    const deadline = Date.now() + this.#waitMs;
    for (;;) {
      try {
        return await this.#sessions.take(id, host, port);
      } catch (error) {
        if (this.#canceled) return null;
        if (!error.unreachable || Date.now() >= deadline) throw error;
        this.#update({ phase: 'waiting', prompt: OPEN_DBI });
        for (const until = Date.now() + this.#retryMs; Date.now() < until && !this.#canceled;) await sleep(Math.min(250, this.#retryMs));
        if (this.#canceled) return null;
      }
    }
  }

  async run() {
    const { id } = this.#console;
    const { path: file, filename } = this.#pkg;
    let handle = null;
    try {
      handle = await fs.promises.open(file, 'r');
      const { size } = await handle.stat();
      if (size !== this.#pkg.file_size) throw new Error('The file changed since it was scanned. Rescan the library and try again.');
      const client = await this.#connect();
      if (this.#canceled || !client) return { outcome: 'canceled', error: '' };
      this.#update({ phase: 'installing', prompt: '' });
      const sent = (bytes) => this.#update({ sentBytes: bytes, downloadedBytes: bytes, progress: size ? Math.min(99.9, (bytes / size) * 100) : 0 });
      await client.store(uploadName(filename), chunks(handle, size, () => this.#canceled), {
        onSent: sent,
        onFinishing: () => this.#update({ prompt: 'Finishing installation' }),
      });
      if (this.#canceled) return { outcome: 'canceled', error: '' };
      this.#sessions.release(id);
      return { outcome: 'completed', error: '' };
    } catch (error) {
      this.#sessions.drop(id);
      if (this.#canceled) return { outcome: 'canceled', error: '' };
      return { outcome: 'failed', error: error.code === 'ENOENT' ? 'The package file is missing' : error.message || 'Installation failed' };
    } finally {
      await handle?.close().catch(() => {});
    }
  }
}

// A file in pieces, until `stopped()`.
export async function* chunks(handle, size, stopped) {
  for (let offset = 0; offset < size && !stopped();) {
    const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(Math.min(CHUNK, size - offset)), 0, Math.min(CHUNK, size - offset), offset);
    if (!bytesRead) throw new Error('The package file got shorter while it was being sent');
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}
