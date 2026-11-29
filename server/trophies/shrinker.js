// Shrinks pictures on a few worker threads, so a sync neither stalls the
// server (an install may be running) nor waits on each picture. Threads start
// on the first picture and stop on close(). If a thread fails, its pictures
// are kept as they came and the rest are shrunk on the main thread.

import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { shrinkPng } from './png.js';

const WORKER_URL = new URL('./shrink-worker.js', import.meta.url);

export class Shrinker {
  #count;
  #threads = [];
  #pending = new Map(); // id -> { resolve, png, thread }
  #lastId = 0;
  #next = 0;
  #inline = false;

  constructor({ threads = Math.max(1, Math.min(3, os.availableParallelism() - 1)) } = {}) {
    this.#count = threads;
  }

  // Resolves to a PNG that fits in size x size (see shrinkPng). Never rejects.
  shrink(png, size) {
    const thread = this.#thread();
    if (!thread) return shrinkPng(png, size);
    return new Promise((resolve) => {
      const id = ++this.#lastId;
      this.#pending.set(id, { resolve, png, thread });
      thread.postMessage({ id, png, size });
    });
  }

  async close() {
    const threads = this.#threads;
    this.#threads = [];
    this.#inline = true;
    for (const thread of threads) this.#release(thread);
    await Promise.all(threads.map((thread) => thread.terminate()));
  }

  #thread() {
    if (this.#inline) return null;
    if (this.#threads.length < this.#count) {
      try {
        this.#threads.push(this.#spawn());
      } catch {
        this.#inline = true;
        return null;
      }
    }
    return this.#threads[this.#next++ % this.#threads.length];
  }

  #spawn() {
    // No CLI flags from the parent, as for the parser's worker.
    const thread = new Worker(WORKER_URL, { name: 'trophy-pictures', execArgv: [] });
    thread.unref();
    thread.on('message', ({ id, png }) => {
      const request = this.#pending.get(id);
      if (!request) return;
      this.#pending.delete(id);
      request.resolve(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
    });
    const died = () => {
      if (!this.#threads.includes(thread)) return; // closed
      this.#threads = this.#threads.filter((entry) => entry !== thread);
      this.#inline = true;
      this.#release(thread);
    };
    thread.on('error', died);
    thread.on('exit', died);
    return thread;
  }

  // Answers a thread's unfinished pictures with the pictures themselves.
  #release(thread) {
    for (const [id, request] of this.#pending) {
      if (request.thread !== thread) continue;
      this.#pending.delete(id);
      request.resolve(request.png);
    }
  }
}
