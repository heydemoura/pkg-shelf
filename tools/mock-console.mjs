#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Mock PS5 console running PKG Manager 1.5.1 ("Direct Install" method).
//
// A behavioural port of the console side of itsPLK's PKG Manager
// (https://github.com/itsPLK/ps5-pkg-manager, commit 914311f, GPL-3.0):
//
//   src/http_server.c    REST routes on :8844
//   src/install_queue.c  process-owned install queue + worker tick
//   src/installer.c      installer status, live start, cancel
//   src/ws_upload.c      RFC 6455 listener on :18842, upload protocol
//   src/ws_stream.c      demand-paged 1 MiB segment cache ("live session")
//   src/pkg_scanner.c    install eligibility rules and their exact strings
//   src/app_info.c       version normalisation / comparison
//   tests/ps5_sim.c      request pattern of the PS5 system installer
//
// The port follows the C code line by line where behaviour is observable from
// the network, quirks included, so that an uploader which works against this
// mock works against a console. Anything that is NOT upstream behaviour lives
// under /__mock/ or behind an option and is marked "mock-only".
//
// Usage as a module:
//   import { startMockConsole } from './tools/mock-console.mjs';
//   const ps5 = await startMockConsole({ port: 0, wsPort: 0 });
//   ... ps5.url, ps5.state.queue, await ps5.waitForJob(id, 'completed') ...
//   await ps5.close();
//
// Usage as a CLI:  node tools/mock-console.mjs --help

import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { parsePkgPrefix, scanVersion } from './lib/pkg-header.mjs';

const SEG = 1024 * 1024; // WS_LIVE_SEG_SIZE
const MAX_TOTAL = 256 * 1024 * 1024 * 1024; // WS_DIRECT_MAX_TOTAL
const ICON_MAX = 10 * 1024 * 1024; // WS_DIRECT_ICON_MAX
const WS_TEXT_MAX = 16 * 1024;
const WS_BIN_MSG_MAX = 8 * 1024 * 1024;
const WS_FRAME_CAP = WS_BIN_MSG_MAX + 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_JOBS = 256; // INSTALL_QUEUE_MAX_JOBS
const HEADER_END = 64 * 1024; // first-chunk header re-read size
const BULK_CHUNK = 16 * 1024 * 1024; // PS5 bulk range size
const STREAM_SEND_CHUNK = 2048 * 1024; // stream_server.c read granularity
const VERIFY_WINDOW = 4 * BULK_CHUNK; // bound for the hash reorder buffer
const POST_LIMIT = 64 * 1024 - 1;
const QUEUE_POST_LIMIT = 512 * 1024;

const PENDING = new Set(['queued', 'checking', 'preparing', 'installing', 'canceling', 'blocked']);
const KINDS = new Set(['base', 'update', 'dlc']);

const REAL_STORAGE = {
  internal: { free: 481276526592, total: 1995416338432, used: 1514139811840 },
  nvme: { available: false, free: 0, total: 0, used: 0 },
  usb: { available: false, free: 0, total: 0, used: 0 },
};

const nowMs = () => performance.now();

// ───────────────────────── C-string helpers ─────────────────────────

const byteLen = (text) => Buffer.byteLength(text, 'utf8');

/** snprintf("%s") into a char[size]: keep at most size-1 bytes, never split a UTF-8 sequence. */
function fit(text, size) {
  const value = String(text ?? '');
  if (byteLen(value) < size) return value;
  let out = '';
  let used = 0;
  for (const ch of value) {
    const n = byteLen(ch);
    if (used + n > size - 1) break;
    out += ch;
    used += n;
  }
  return out;
}

/** Request body as a C string: raw bytes (latin1 keeps offsets), cut at the first NUL. */
function cBody(buffer) {
  const text = buffer.toString('latin1');
  const nul = text.indexOf('\0');
  return nul >= 0 ? text.slice(0, nul) : text;
}

const fromBytes = (latin1) => Buffer.from(latin1, 'latin1').toString('utf8');

/**
 * extract_json_string_value() / wsj_string(): first textual occurrence of
 * "key", next ':', next '"', then everything up to the closing quote. A
 * backslash drops itself and keeps the next byte, so \uXXXX is NOT decoded.
 * Returns null when the key (or a following string) is absent.
 */
function extractString(body, key, outMax) {
  const pattern = `"${key}"`;
  const p = body.indexOf(pattern);
  if (p < 0) return null;
  const colon = body.indexOf(':', p + pattern.length);
  if (colon < 0) return null;
  let q = body.indexOf('"', colon);
  if (q < 0) return null;
  q++;
  let out = '';
  while (q < body.length && body[q] !== '"' && out.length + 1 < outMax) {
    if (body[q] === '\\' && q + 1 < body.length) q++;
    out += body[q++];
  }
  return fromBytes(out);
}

/** strtoull(text, NULL, 10). Values beyond the safe integer range become Infinity. */
function strtoull(text) {
  const match = /^[ \t\n\v\f\r]*([+-]?)(\d+)/.exec(text);
  if (!match) return 0;
  let value = BigInt(match[2]);
  const max = 0xffffffffffffffffn;
  if (value > max) value = max;
  if (match[1] === '-') value = (max + 1n - value) & max;
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : Infinity;
}

/** `strstr(body, "\"key\"")`, `strchr(':')`, `strtoull()` as used for id / total / queue_id. */
function extractNumber(body, key) {
  const p = body.indexOf(`"${key}"`);
  if (p < 0) return 0;
  const colon = body.indexOf(':', p + key.length + 2);
  if (colon < 0) return 0;
  return strtoull(body.slice(colon + 1));
}

/** wsj_u64(): like extractNumber but tolerates a quoted number; null when the key is missing. */
function wsjNumber(body, key) {
  const p = body.indexOf(`"${key}"`);
  if (p < 0) return null;
  let q = body.indexOf(':', p + key.length + 2);
  if (q < 0) return null;
  q++;
  while (body[q] === ' ' || body[q] === '\t') q++;
  if (body[q] === '"') q++;
  return strtoull(body.slice(q));
}

const jstr = (text) => JSON.stringify(String(text ?? ''));

// ───────────────────────── versions (app_info.c) ─────────────────────────

/** app_info_normalize_version(): the form in which the console reports installed versions. */
export function normalizeVersion(input) {
  if (input === undefined || input === null || input === '') return '';
  const text = String(input).replace(/^[vV\s]+/, '');
  if (text === '') return 'v1.00';
  const [maj, min, patch] = scanVersion(text);
  const pad = (n) => String(n).padStart(2, '0');
  if (patch !== undefined) {
    if (min === 0 && patch > 0) return `v${maj}.${pad(patch)}`;
    if (patch === 0) return `v${maj}.${pad(min)}`;
    return `v${maj}.${min}.${patch}`;
  }
  if (min !== undefined) {
    if (text[0] === '0' || (text[1] !== '.' && text[1] !== undefined && text[2] === '.')) return `v${pad(maj)}.${pad(min)}`;
    return `v${maj}.${pad(min)}`;
  }
  if (maj !== undefined) return `v${maj}.00`;
  return `v${text}`;
}

function versionParts(version) {
  const text = String(version ?? '').replace(/^[vV\s]+/, '');
  if (text === '') return [0, 0, 0];
  const [a, b, c] = scanVersion(text);
  if (c !== undefined) return b === 0 && c > 0 ? [a, c, 0] : [a, b, c];
  if (b !== undefined) return [a, b, 0];
  if (a !== undefined) return [a, 0, 0];
  return [0, 0, 0];
}

/** app_info_compare_versions(): <0, 0, >0. Note "01.000.005" equals "1.05". */
export function compareVersions(a, b) {
  const x = versionParts(a);
  const y = versionParts(b);
  if (x[0] !== y[0]) return x[0] - y[0];
  if (x[1] !== y[1]) return x[1] - y[1];
  return x[2] - y[2];
}

// ───────────────────────── options ─────────────────────────

function storageFrom(option) {
  const pick = (value, fallback) => {
    const source = value && typeof value === 'object' ? value : {};
    const total = Number(source.total ?? fallback.total) || 0;
    const free = Math.min(total, Number(source.free ?? fallback.free) || 0);
    const used = Number(source.used ?? Math.max(0, total - free)) || 0;
    return { free, total, used };
  };
  const input = option && typeof option === 'object' ? option : {};
  const internalIn = input.internal ?? (input.total !== undefined || input.free !== undefined ? input : null);
  const internal = pick(internalIn, REAL_STORAGE.internal);
  const external = (value) => {
    if (!value || typeof value !== 'object') return { available: false, free: 0, total: 0, used: 0 };
    const sizes = pick(value, { free: 0, total: 0 });
    const available = value.available ?? sizes.total > 0;
    return available ? { available: true, ...sizes } : { available: false, free: 0, total: 0, used: 0 };
  };
  return { internal, nvme: external(input.nvme), usb: external(input.usb) };
}

function positive(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new TypeError(`mock-console: option "${name}" must be a non-negative number`);
  return n;
}

// ───────────────────────── live session (ws_stream.c) ─────────────────────────

class LiveCache {
  constructor(ctx) {
    this.ctx = ctx;
    this.active = false;
    this.aborted = false;
    this.uploadComplete = false;
    this.refs = 0;
    this.freePending = false;
    this.sessionId = '';
    this.filename = '';
    this.total = 0;
    this.nsegs = 0;
    this.nslots = 0;
    this.waitQueue = [];
    this.seekFn = null;
    this.free();
  }

  free() {
    this.present = null;
    this.slotOf = null;
    this.slotBuf = null;
    this.lastUse = null;
    this.slotRead = null;
    this.slotSeg = null;
    this.waiters = null;
    this.ackedEver = null;
    this.seekSent = null;
    this.freePending = false;
    this.parked = 0;
    this.ackedBytes = 0;
    this.ackedCount = 0;
    this.residentBytes = 0;
    this.slotsUsed = 0;
  }

  /** ws_live_create(): 0 ok, -2 busy, -1 error. */
  create(filename, totalSize) {
    if (!filename || totalSize === 0) return { rc: -1 };
    const slash = filename.lastIndexOf('/');
    const base = slash >= 0 ? filename.slice(slash + 1) : filename;
    if (base === '' || base === '.' || base === '..') return { rc: -1 };
    if (this.active) {
      if (!this.aborted && this.filename === base && this.total === totalSize) return { rc: 0, sid: this.sessionId };
      return { rc: -2 };
    }
    if (this.refs > 0) return { rc: -2 };
    const nsegs = Math.ceil(totalSize / SEG);
    let nslots = this.ctx.slots;
    if (nslots > nsegs + 4) nslots = nsegs + 4;
    if (nslots < 4) nslots = 4;
    this.present = new Uint8Array(nsegs);
    this.slotOf = new Int32Array(nsegs).fill(-1);
    this.slotBuf = new Array(nslots).fill(null);
    this.lastUse = new Float64Array(nslots);
    this.slotRead = new Uint8Array(nslots);
    this.slotSeg = new Int32Array(nslots).fill(-1);
    this.waiters = new Int32Array(nsegs);
    this.ackedEver = new Uint8Array(nsegs);
    this.seekSent = new Float64Array(nsegs).fill(-Infinity);
    this.sessionId = crypto.randomBytes(8).toString('hex');
    this.filename = fit(base, 256);
    this.total = totalSize;
    this.nsegs = nsegs;
    this.nslots = nslots;
    this.presentCount = 0;
    this.served = 0;
    this.runHi = 0;
    this.peakSeg = 0;
    this.tick = 0;
    this.uploadComplete = false;
    this.aborted = false;
    this.refs = 0;
    this.freePending = false;
    this.parked = 0;
    this.ackedBytes = 0;
    this.ackedCount = 0;
    this.ackedPrefix = 0;
    this.residentBytes = 0;
    this.slotsUsed = 0;
    this.active = true;
    this.ctx.log(`[WS] live session '${this.sessionId}' ready: file='${base}' total=${totalSize} segs=${nsegs} slots=${nslots}`);
    return { rc: 0, sid: this.sessionId };
  }

  checkId(sid) {
    return Boolean(sid) && this.active && this.sessionId === sid;
  }

  segLen(seg) {
    const start = seg * SEG;
    if (start >= this.total) return 0;
    return Math.min(SEG, this.total - start);
  }

  /** alloc_slot_locked(): slot index, or -1 when nothing may be evicted right now. */
  allocSlot(seg) {
    if (seg < this.nsegs && this.slotOf[seg] >= 0) return this.slotOf[seg];
    let freeSlot = -1;
    for (let i = 0; i < this.nslots; i++) {
      if (this.slotSeg[i] < 0) { freeSlot = i; break; }
    }
    if (freeSlot < 0) {
      const incomingWaited = seg < this.nsegs && this.waiters[seg] > 0;
      const far = seg >= this.peakSeg;
      let oldest = 0;
      let oldestSeg = -1;
      // Upstream scans segments 1..nsegs; resident segments are exactly the
      // slot table, and LRU stamps are unique, so scanning slots is equivalent.
      for (let i = 0; i < this.nslots; i++) {
        const s = this.slotSeg[i];
        if (s < 1 || !this.present[s]) continue; // segment 0 is pinned
        if (this.waiters[s] > 0) continue;
        let evictable = false;
        if (this.runHi >= (s + 1) * SEG) evictable = true; // A: served-past
        else if (incomingWaited && this.ackedEver[s]) evictable = true; // B: urgent read
        else if (this.peakSeg > 0 && this.ackedEver[s] && (far || s !== seg)) evictable = true; // C: demand page
        if (!evictable) continue;
        const stamp = this.lastUse[i];
        if (oldestSeg < 0 || stamp < oldest) {
          oldest = stamp;
          oldestSeg = s;
        }
      }
      if (oldestSeg < 0) return -1;
      freeSlot = this.slotOf[oldestSeg];
      this.ctx.stats.evictions++;
      if (!this.slotRead[freeSlot]) this.ctx.stats.unread_evictions++;
      this.slotRead[freeSlot] = 0;
      this.present[oldestSeg] = 0;
      this.slotOf[oldestSeg] = -1;
      this.slotBuf[freeSlot] = null;
      this.residentBytes -= this.segLen(oldestSeg);
      this.slotsUsed--;
    }
    if (seg < this.nsegs) {
      this.slotOf[seg] = freeSlot;
      this.slotSeg[freeSlot] = seg;
      this.slotsUsed++;
    }
    return freeSlot;
  }

  /** store_seg_locked(): slot index, 1 no overlap, -1 protocol error, -2 busy. */
  storeSeg(seg, data, offset, len) {
    const sStart = seg * SEG;
    const sLen = this.segLen(seg);
    const lastEnd = offset + len;
    const wStart = Math.max(offset, sStart);
    const wEnd = Math.min(lastEnd, sStart + sLen);
    if (wEnd <= wStart) return 1;
    if (wEnd - wStart !== sLen) return -1;
    const resident = this.present[seg];
    const repeated = this.ackedEver[seg];
    const slot = this.allocSlot(seg);
    if (slot < 0) return -2;
    if (resident) this.ctx.stats.duplicate_segments++;
    else if (repeated) this.ctx.stats.reloaded_segments++;
    if (!resident) this.slotRead[slot] = 0;
    if (offset === sStart && len === sLen) {
      this.slotBuf[slot] = data; // the message is the segment: keep it, no copy
    } else {
      const copy = Buffer.allocUnsafe(sLen);
      data.copy(copy, 0, wStart - offset, wStart - offset + sLen);
      this.slotBuf[slot] = copy;
    }
    if (!this.present[seg]) {
      this.present[seg] = 1;
      this.presentCount++;
      this.residentBytes += sLen;
    }
    if (!this.ackedEver[seg]) {
      this.ackedEver[seg] = 1;
      this.ackedBytes += sLen;
      this.ackedCount++;
    }
    this.lastUse[slot] = ++this.tick;
    return slot;
  }

  /** ws_live_try_write(): 0 stored, -1 fatal, -2 busy. */
  tryWrite(offset, data) {
    const len = data.length;
    if (!this.active || this.aborted) return -1;
    if (len === 0) return 0;
    if (offset + len > this.total || offset % SEG !== 0) return -1;
    const firstSeg = offset / SEG;
    const lastSeg = Math.floor((offset + len - 1) / SEG);
    for (let s = firstSeg; s <= lastSeg; s++) {
      const r = this.storeSeg(s, data, offset, len);
      if (r === 1) continue;
      if (r === -1) return -1;
      if (r === -2) return -2;
    }
    this.broadcast();
    return 0;
  }

  demandWindow() {
    return Math.max(1, Math.min(8, Math.floor(this.nslots / 4)));
  }

  waiterCount() {
    return this.active && this.waiters ? this.parked : 0;
  }

  /** ws_live_finish(): every segment stored at least once. */
  finish() {
    if (!this.active || this.aborted || this.ackedCount !== this.nsegs) return -1;
    this.uploadComplete = true;
    this.ctx.log(`[WS] live upload byte-complete: '${this.filename}' (${this.total} bytes)`);
    this.broadcast();
    return 0;
  }

  abort() {
    if (this.active && !this.aborted) {
      this.aborted = true;
      if (!this.uploadComplete) this.ctx.log(`[WS] live session aborted (${this.residentBytes}/${this.total} bytes present)`);
    }
    this.broadcast();
  }

  destroy() {
    if (!this.active) return;
    this.active = false;
    this.aborted = true;
    this.broadcast();
    if (this.refs === 0) {
      this.free();
      this.ctx.log('[WS] live session destroyed');
    } else {
      this.freePending = true;
    }
    this.uploadComplete = false;
    this.sessionId = '';
    this.filename = '';
    this.total = 0;
    this.nsegs = 0;
    this.presentCount = 0;
    this.served = 0;
  }

  attach() {
    if (!this.active) return -1;
    this.refs++;
    return 0;
  }

  detach() {
    if (this.refs > 0) this.refs--;
    if (this.refs === 0 && this.freePending) {
      this.free();
      this.ctx.log('[WS] live session destroyed (deferred)');
    }
  }

  broadcast() {
    if (this.waitQueue.length === 0) return;
    const queue = this.waitQueue;
    this.waitQueue = [];
    for (const wake of queue) wake();
  }

  /** tick_wait(): sleep until a change, at most 1 s; resolves true once the deadline has passed. */
  tickWait(deadline) {
    return new Promise((resolve) => {
      let settled = false;
      const wake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(nowMs() >= deadline);
      };
      const timer = setTimeout(wake, Math.max(0, Math.min(1000, deadline - nowMs())));
      timer.unref?.();
      this.waitQueue.push(wake);
    });
  }

  /** ws_live_wait_header(): 0 once segment 0 is present, -1 on abort / timeout. */
  async waitHeader(timeoutMs) {
    const deadline = nowMs() + timeoutMs;
    for (;;) {
      if (!this.active || this.aborted) return -1;
      if (this.nsegs > 0 && this.present[0]) return 0;
      if (await this.tickWait(deadline)) return -1;
    }
  }

  /** ws_live_get_header(): the cached prefix (at most len bytes), or null. */
  getHeader(len) {
    if (!this.active || this.nsegs === 0 || !this.present[0]) return null;
    const full = this.segLen(0);
    return this.slotBuf[this.slotOf[0]].subarray(0, Math.min(len, full));
  }

  /**
   * ws_live_read(): fill dst with exactly `count` bytes from `off` (clipped at
   * EOF). Resolves the byte count, 0 at EOF, -1 on abort / timeout. A missing
   * segment parks the reader on it (which shields it from eviction) and emits
   * a coalesced seek to the uploader.
   */
  async read(off, dst, count) {
    if (count === 0) return 0;
    if (!this.active) return -1;
    if (off >= this.total) return 0;
    if (count > this.total - off) count = this.total - off;
    let got = 0;
    const readStart = off;
    const servedEnd = off + count;
    const deadline = nowMs() + this.ctx.liveTimeoutMs;
    for (;;) {
      if (this.aborted) return -1;
      const end = off + (count - got);
      let miss = end;
      for (let o = off; o < end;) {
        const s = Math.floor(o / SEG);
        if (s >= this.nsegs || !this.present[s]) { miss = o; break; }
        const sEnd = Math.min((s + 1) * SEG, this.total);
        o = sEnd > o ? sEnd : o + 1;
        if (o >= end) { miss = end; break; }
      }
      if (miss >= end) {
        while (got < count) {
          const s = Math.floor(off / SEG);
          const slot = s < this.nsegs ? this.slotOf[s] : -1;
          if (slot < 0) break;
          const so = off - s * SEG;
          let m = SEG - so;
          if (m > count - got) m = count - got;
          const segLeft = this.segLen(s);
          if (so + m > segLeft) m = segLeft - so;
          if (m === 0) break;
          this.slotBuf[slot].copy(dst, got, so, so + m);
          this.lastUse[slot] = ++this.tick;
          this.slotRead[slot] = 1;
          this.served += m;
          off += m;
          got += m;
        }
        this.broadcast();
        if (got >= count) {
          // Eviction high-water mark: only contiguous forward reads advance it.
          if (readStart <= this.runHi + SEG && servedEnd > this.runHi) this.runHi = servedEnd;
          return got;
        }
        continue;
      }
      const needSeg = Math.floor(miss / SEG);
      if (needSeg > this.peakSeg && needSeg < this.nsegs) this.peakSeg = needSeg;
      if (needSeg < this.nsegs) {
        this.waiters[needSeg]++;
        this.parked++;
      }
      // Segment 0 is the pinned header: wait for it, never seek for it.
      let emitted = false;
      if (needSeg > 0 && needSeg < this.nsegs && Date.now() - this.seekSent[needSeg] > this.ctx.seekResendMs) {
        this.seekSent[needSeg] = Date.now();
        emitted = true;
      }
      if (emitted && this.seekFn) {
        this.seekFn(needSeg);
        if (!this.active || this.aborted) {
          this.unpark(needSeg);
          return -1;
        }
        if (this.present[needSeg]) {
          this.unpark(needSeg);
          continue;
        }
      }
      const expired = await this.tickWait(deadline);
      this.unpark(needSeg);
      if (expired) {
        this.ctx.log(`[WS] live read timed out at off=${off}`);
        return -1;
      }
    }
  }

  unpark(seg) {
    if (this.waiters && seg < this.nsegs && this.waiters[seg] > 0) {
      this.waiters[seg]--;
      this.parked--;
    }
  }

  /** ws_live_get_resume_offset(): contiguous prefix acknowledged at least once. */
  resumeOffset() {
    if (!this.active || !this.ackedEver) return 0;
    while (this.ackedPrefix < this.nsegs && this.ackedEver[this.ackedPrefix]) this.ackedPrefix++;
    return Math.min(this.ackedPrefix * SEG, this.total);
  }

  /** ws_live_get_status() */
  statusJson() {
    if (!this.active) {
      return `{"active":false,"aborted":${this.aborted},"session_id":"","filename":"",` +
        '"total":0,"received":0,"served":0,"complete":false,"header_ready":false,"slots_used":0,"slots":0}';
    }
    const headerReady = !this.aborted && this.nsegs > 0 && this.present[0] === 1;
    return `{"active":true,"aborted":${this.aborted},"session_id":${jstr(this.sessionId)},"filename":${jstr(this.filename)},` +
      `"total":${this.total},"received":${this.ackedBytes},"served":${this.served},` +
      `"complete":${this.uploadComplete},"header_ready":${headerReady},"resident":${this.residentBytes},` +
      `"slots_used":${this.slotsUsed},"slots":${this.nslots}}`;
  }
}

// ───────────────────────── installer (installer.c + ps5_sim.c) ─────────────────────────

function blankStatus() {
  return {
    is_installing: false, pkg_path: '', title_id: '', title_name: '', content_id: '', pkg_kind: '',
    pkg_version: '', status_str: '', downloaded_bytes: 0, stream_served_bytes: 0, total_bytes: 0,
    progress_percent: 0, error_code: 0, completed: false, failed: false, is_multipart: false,
    current_part: 0, total_parts: 0, waiting_for_disc: false, is_direct_storage: false, prompt_message: '',
  };
}

class Installer {
  constructor(ctx) {
    this.ctx = ctx;
    this.status = blankStatus();
    this.status.status_str = 'idle';
    this.workerBusy = false;
    this.cancelCleanup = false;
    this.run = null;
    this.sleepers = new Set();
    this.tokens = 0;
    this.lastRefill = nowMs();
  }

  /** installer_is_busy(): includes worker and cancellation cleanup. */
  isBusy() {
    return this.workerBusy || this.cancelCleanup || this.status.is_installing;
  }

  /** installer_status_to_json(): the /api/poll payload. */
  toJson() {
    const s = this.status;
    return '{' +
      `"is_installing":${s.is_installing},"pkg_path":${jstr(s.pkg_path)},"title_id":${jstr(s.title_id)},` +
      `"title_name":${jstr(s.title_name)},"content_id":${jstr(s.content_id)},"pkg_kind":${jstr(s.pkg_kind)},` +
      `"status":${jstr(s.status_str)},"downloaded_bytes":${s.downloaded_bytes},"total_bytes":${s.total_bytes},` +
      `"progress":${s.progress_percent.toFixed(2)},"error_code":${s.error_code},"completed":${s.completed},` +
      `"failed":${s.failed},"is_multipart":${s.is_multipart},"current_part":${s.current_part},` +
      `"total_parts":${s.total_parts},"waiting_for_disc":${s.waiting_for_disc},` +
      `"is_direct_storage":${s.is_direct_storage},"prompt_message":${jstr(s.prompt_message)}}`;
  }

  /** Wake every simulated wait (cancel, resume, speed change, shutdown). */
  kick() {
    const sleepers = [...this.sleepers];
    this.sleepers.clear();
    for (const wake of sleepers) wake();
  }

  delay(ms) {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      timer.unref?.();
      this.sleepers.add(wake);
    });
  }

  /** Simulated wall time that does not advance while paused. False when the run was canceled. */
  async sleepActive(run, ms) {
    let left = ms;
    let last = nowMs();
    while (left > 0) {
      if (run.canceled) return false;
      await this.delay(Math.min(left, 25));
      const now = nowMs();
      if (!this.ctx.paused) left -= now - last;
      last = now;
    }
    while (this.ctx.paused && !run.canceled) await this.delay(25);
    return !run.canceled;
  }

  /** Token bucket shared by all simulated PS5 connections: `speed` bytes per second in total. */
  async consume(run, bytes) {
    let need = bytes;
    while (need > 0) {
      if (run.canceled) return false;
      if (this.ctx.paused) {
        await this.delay(25);
        this.lastRefill = nowMs();
        continue;
      }
      const speed = this.ctx.speed;
      if (!(speed > 0) || !Number.isFinite(speed)) return true;
      const now = nowMs();
      this.tokens = Math.min(this.tokens + (speed * (now - this.lastRefill)) / 1000, Math.max(speed * 0.1, STREAM_SEND_CHUNK));
      this.lastRefill = now;
      const take = Math.min(need, Math.floor(this.tokens));
      if (take > 0) {
        this.tokens -= take;
        need -= take;
        if (need <= 0) break;
      }
      await this.delay(Math.max(1, Math.min(40, (Math.min(need, speed * 0.04) / speed) * 1000)));
    }
    return !run.canceled;
  }

  /** installer_notify_bytes_streamed() plus the monitor loop's "stream done" transition. */
  notifyBytesStreamed(run, bytes) {
    const s = this.status;
    if (!s.is_installing) return;
    s.downloaded_bytes += bytes;
    s.stream_served_bytes += bytes;
    if (s.total_bytes > 0) {
      if (s.downloaded_bytes > s.total_bytes) s.downloaded_bytes = s.total_bytes;
      s.progress_percent = Math.min(100, Math.fround((Math.fround(s.downloaded_bytes) / Math.fround(s.total_bytes)) * 100));
    }
    if (!run.streamDone && s.total_bytes > 0 && s.downloaded_bytes >= s.total_bytes) {
      run.streamDone = true;
      s.status_str = 'installing';
      s.prompt_message = fit(`Finishing installation of ${run.displayName}...`, 256);
      this.ctx.log(`[INSTALLER] Stream transfer 100% complete (${s.downloaded_bytes} / ${s.total_bytes} bytes). Waiting for system finalization...`);
    }
    const target = this.ctx.pauseAtPercent;
    if (target !== null && s.progress_percent >= target) {
      this.ctx.pauseAtPercent = null;
      this.ctx.paused = true;
      this.ctx.log(`[MOCK] paused at ${s.progress_percent.toFixed(1)}%`);
      this.ctx.events.emit('paused', s.progress_percent);
    }
  }

  /** validate_install_storage(): -10 when no supported destination has room. */
  validateStorage(titleId, required) {
    const st = this.ctx.storage;
    const isPs4 = /^cusa/i.test(titleId);
    let maxAvail = st.internal.free;
    if (st.nvme.available && st.nvme.free > maxAvail) maxAvail = st.nvme.free;
    if (isPs4 && st.usb.available && st.usb.free > maxAvail) maxAvail = st.usb.free;
    return maxAvail < required ? -10 : 0;
  }

  /** installer_start_live(): 0 started, -2 busy, -1 bad session, -10 no space, -14 header timeout. */
  async startLive(liveUri, jobId) {
    const s = this.status;
    if (this.workerBusy || this.cancelCleanup || s.is_installing) return -2;
    if (!liveUri || !liveUri.startsWith('live:')) return -1;
    const sid = liveUri.slice(5);
    const live = this.ctx.live;
    if (!sid || !live.checkId(sid)) return -1;
    const liveTotal = live.total;
    if (liveTotal === 0) return -1;
    if (await live.waitHeader(this.ctx.headerWaitMs) !== 0) return -14;

    // pkg_parser_parse_mem() over the cached megabyte; failure is not fatal.
    const header = live.getHeader(SEG);
    const parsed = header ? parsePkgPrefix(header, liveTotal) : parsePkgPrefix(null, liveTotal);
    if (!parsed.ok) this.ctx.log(`[INSTALLER] Live header parse failed (stage ${parsed.stage}, ${header ? header.length : 0} bytes); proceeding with fallback metadata`);
    const detail = { title_id: parsed.title_id, title_name: parsed.title_name, content_id: parsed.content_id, app_version: parsed.app_version, pkg_type_str: parsed.pkg_type };
    // Metadata the uploader sent with /api/upload/init wins over the header.
    const meta = this.ctx.ws.getMetadata(sid);
    if (meta) {
      if (meta.title) detail.title_name = fit(meta.title, 256);
      if (meta.titleId) detail.title_id = fit(meta.titleId, 32);
      if (meta.version) detail.app_version = fit(meta.version, 32);
      if (KINDS.has(meta.kind)) detail.pkg_type_str = meta.kind;
    }
    const required = liveTotal;
    const storageCheck = this.validateStorage(detail.title_id, required);
    if (storageCheck !== 0) return storageCheck;
    if (s.is_installing) return -2;

    Object.assign(s, blankStatus());
    s.is_installing = true;
    s.pkg_path = liveUri;
    s.title_id = detail.title_id;
    s.title_name = detail.title_name;
    s.content_id = detail.content_id;
    s.pkg_kind = detail.pkg_type_str;
    s.pkg_version = detail.app_version;
    s.status_str = 'transferring';
    s.prompt_message = `Installing ${fit(s.title_name || 'Package', 201)}...`;
    s.total_bytes = required;

    const run = {
      jobId, sid, total: required, canceled: false, readFailed: false, stop: false, streamDone: false,
      failure: null, displayName: s.title_name || 'package.pkg', parsed,
      next: HEADER_END, unique: 0, served: 0, seeks: 0, skipped: 0, bulk: false, startedAt: Date.now(),
      hash: this.ctx.verify ? crypto.createHash('sha256') : null, hashPos: 0, pending: new Map(),
    };
    this.run = run;
    this.workerBusy = true;
    this.ctx.log(`[INSTALLER] Installing ${s.title_name || 'Package'} (live)... total_bytes=${required}`);
    this.worker(run).catch((error) => {
      this.ctx.log(`[MOCK] installer worker crashed: ${error?.stack || error}`);
      this.fail(run, 'Installation failed', -1);
    }).finally(() => {
      this.workerBusy = false;
      this.ctx.events.emit('installer-idle');
    });
    return 0;
  }

  /** installer_cancel_path(): 0 canceled, -1 nothing matching is installing. */
  cancelPath(expectedPath) {
    const s = this.status;
    if (!s.is_installing || (expectedPath && s.pkg_path !== expectedPath)) return -1;
    this.ctx.log('[INSTALLER] Cancel requested');
    if (this.run) this.run.canceled = true;
    this.cancelCleanup = true;
    s.is_installing = false;
    s.failed = true;
    s.status_str = 'canceled';
    s.prompt_message = 'Installation was canceled';
    this.ctx.live.abort();
    this.ctx.live.destroy();
    this.cancelCleanup = false;
    this.kick();
    return 0;
  }

  fail(run, message, code) {
    const s = this.status;
    if (run.canceled || !s.is_installing) return;
    s.is_installing = false;
    s.failed = true;
    s.error_code = code;
    s.status_str = 'error';
    s.prompt_message = fit(message, 256);
    run.failure = s.prompt_message;
    run.stop = true;
    this.ctx.log(`[INSTALLER] ${message}`);
    // Readers parked on a seek only wake on a session change.
    this.ctx.live.abort();
    this.kick();
  }

  /**
   * Mock-only fast-forward (skipTo): move the bulk cursor ahead on the 16 MiB
   * range grid and credit the bytes in between as delivered. The uploader is
   * simply never asked for them.
   */
  applySkip() {
    const target = this.ctx.skipToPercent;
    const run = this.run;
    if (target === null || !run || !run.bulk || run.canceled || run.stop || !this.status.is_installing) return;
    this.ctx.skipToPercent = null;
    const bytes = (run.total * target) / 100;
    const want = Math.min(run.total, HEADER_END + Math.floor(Math.max(0, bytes - HEADER_END) / BULK_CHUNK) * BULK_CHUNK);
    if (want <= run.next) return;
    const skipped = want - run.next;
    run.next = want;
    run.skipped += skipped;
    run.hash = null; // the stream is no longer complete, so there is nothing to verify
    this.ctx.log(`[MOCK] skipped ahead ${skipped} bytes to ${((want / run.total) * 100).toFixed(1)}%`);
    this.notifyBytesStreamed(run, skipped);
  }

  /** Mock-only: a failure requested through failNext(). */
  takeFailure(phase) {
    const pending = this.ctx.pendingFailure;
    if (!pending) return null;
    if (phase !== 'finalize' && pending.at !== 'now') return null;
    this.ctx.pendingFailure = null;
    return pending;
  }

  feedHash(run, off, buf, n) {
    if (!run.hash) return;
    if (off === run.hashPos) {
      run.hash.update(buf.subarray(0, n));
      run.hashPos += n;
      for (let next = run.pending.get(run.hashPos); next; next = run.pending.get(run.hashPos)) {
        run.pending.delete(run.hashPos);
        run.hash.update(next);
        run.hashPos += next.length;
      }
    } else if (off > run.hashPos) {
      run.pending.set(off, Buffer.from(buf.subarray(0, n)));
    }
  }

  /** One HTTP range request of the system installer, served in 2 MiB reads like stream_server.c. */
  async readRange(run, start, end, buf, { unique = false } = {}) {
    const live = this.ctx.live;
    let off = start;
    while (off <= end) {
      while (this.ctx.paused && !run.canceled && !run.stop) await this.delay(25);
      if (run.canceled || run.stop) return false;
      const want = Math.min(STREAM_SEND_CHUNK, end - off + 1);
      const n = await live.read(off, buf, want);
      if (run.canceled) return false;
      if (n <= 0) {
        run.readFailed = true; // "read-short": the session went away under the reader
        return false;
      }
      if (unique) this.feedHash(run, off, buf, n);
      if (!(await this.consume(run, n))) return false;
      run.served += n;
      if (unique) run.unique += n;
      this.notifyBytesStreamed(run, n);
      off += n;
      const failure = unique && off > HEADER_END ? this.takeFailure('transfer') : null;
      if (failure) {
        this.fail(run, failure.message, failure.code);
        return false;
      }
    }
    return true;
  }

  async bulkReader(run, buf) {
    for (;;) {
      // Verify mode keeps the out-of-order span bounded so hashing stays in RAM budget.
      while (run.hash && run.next < run.total && run.next >= run.hashPos + VERIFY_WINDOW && !run.canceled && !run.stop) await this.delay(10);
      if (run.canceled || run.stop || run.next >= run.total) return;
      const start = run.next;
      const end = Math.min(start + BULK_CHUNK - 1, run.total - 1);
      run.next = end + 1;
      if (!(await this.readRange(run, start, end, buf, { unique: true }))) {
        run.stop = true;
        this.ctx.live.broadcast();
        this.kick();
        return;
      }
    }
  }

  /** stream_installer_worker() with the PS5 system installer simulated by the ps5_sim.c pattern. */
  async worker(run) {
    const ctx = this.ctx;
    const s = this.status;
    const live = ctx.live;
    try {
      if (run.canceled) return;
      s.waiting_for_disc = false;
      s.is_direct_storage = false;
      s.status_str = 'transferring';
      s.prompt_message = `Installing package ${fit(run.displayName, 201)}...`;
      s.downloaded_bytes = 0;
      s.stream_served_bytes = 0;
      s.progress_percent = 0;
      if (live.attach() !== 0) {
        this.fail(run, 'Package file not found or cannot be opened', -23);
        return;
      }
      const total = run.total;
      const seeksBefore = ctx.stats.seeks;
      try {
        // Phase 1: header acquisition, a burst of connections re-reading the first 64 KiB.
        const headerBuf = Buffer.allocUnsafe(HEADER_END);
        const headerEnd = Math.min(HEADER_END, total) - 1;
        let first = true;
        for (let c = 0; c < ctx.headerRepeats && !run.stop; c++) {
          for (let r = 0; r < ctx.reqsPerHeader && !run.stop; r++) {
            if (!(await this.readRange(run, 0, headerEnd, headerBuf, { unique: first }))) run.stop = true;
            first = false;
          }
        }
        // Optional far probe (mid/tail table read seen on real consoles). Mock-only knob.
        if (!run.stop && ctx.tailProbe && total > 4 * SEG) {
          const at = Math.max(HEADER_END, Math.floor((total * 0.62) / HEADER_END) * HEADER_END);
          if (!(await this.readRange(run, at, Math.min(at + HEADER_END, total) - 1, headerBuf))) run.stop = true;
        }
        // Phase 3: bulk, contiguous 16 MiB ranges over [65536, end) across parallel connections.
        if (!run.stop && total > HEADER_END) {
          run.bulk = true;
          this.applySkip();
          // Every connection holds up to three segments per 2 MiB read: never run more
          // of them than the cache can serve at once (they would evict each other forever).
          const wanted = ctx.readers ?? (live.nslots >= 32 ? 2 : 1);
          const parallel = Math.max(1, Math.min(wanted, Math.floor((live.nslots - 1) / 3)));
          await Promise.all(Array.from({ length: parallel }, () => this.bulkReader(run, Buffer.allocUnsafe(STREAM_SEND_CHUNK))));
        }
      } finally {
        run.seeks = ctx.stats.seeks - seeksBefore;
        live.detach();
      }
      if (run.canceled) return;
      if (run.failure) return;
      if (run.readFailed) {
        this.fail(run, 'Package source stopped providing data', -4);
        return;
      }
      if (!run.streamDone) {
        run.streamDone = true;
        s.status_str = 'installing';
        s.prompt_message = fit(`Finishing installation of ${run.displayName}...`, 256);
      }
      // System finalization. The upload session stays alive until it ends.
      if (!(await this.sleepActive(run, ctx.finalizeMs))) return;
      const failure = this.takeFailure('finalize');
      if (failure) {
        this.fail(run, failure.message, failure.code);
        return;
      }
      // installer_complete_locked()
      s.downloaded_bytes = s.total_bytes;
      s.progress_percent = 100;
      s.is_installing = false;
      s.completed = true;
      s.status_str = 'playable';
      s.prompt_message = fit(`${s.title_name || 'Package'} is ready to play!`, 256);
      ctx.log(`[INSTALLER] ${s.prompt_message}`);
      ctx.recordInstall(run);
    } finally {
      if (run.failure || run.canceled) ctx.recordFailure(run);
      const canceled = run.canceled;
      live.abort();
      live.destroy();
      // The worker stays busy while it tears down; the queue reports "canceling" meanwhile.
      if (canceled && ctx.cancelCleanupMs > 0 && !ctx.closed) await new Promise((resolve) => { setTimeout(resolve, ctx.cancelCleanupMs).unref?.(); });
    }
  }
}

// ───────────────────────── upload transport state (ws_upload.c) ─────────────────────────

class UploadState {
  constructor(ctx) {
    this.ctx = ctx;
    this.owner = '';
    this.ownerSid = '';
    this.ownerFilename = '';
    this.ownerTotal = 0;
    this.meta = { title: '', titleId: '', version: '', kind: '' };
    this.icon = null;
    this.iconSid = '';
    this.uplink = null;
  }

  clearIcon() {
    this.icon = null;
    this.iconSid = '';
  }

  /** ws_direct_init_session() */
  initSession(filename, total) {
    if (!filename || total === 0 || total > MAX_TOTAL) return { rc: -1 };
    return this.ctx.live.create(filename, total);
  }

  /** ws_direct_owner_matches() */
  ownerMatches(owner, sid) {
    if (!owner || !sid) return false;
    return Boolean(this.owner) && owner === this.owner && sid === this.ownerSid && this.ctx.live.checkId(sid);
  }

  /** ws_direct_init_owned(): owner tokens must be 32..64 bytes. */
  initOwned(filename, total, owner, resumeSid) {
    const ownerLen = owner ? byteLen(owner) : 0;
    if (!owner || ownerLen < 32 || ownerLen > 64 || !filename || !total || total > MAX_TOTAL) return { rc: -1 };
    const live = this.ctx.live;
    if (live.active) {
      const same = Boolean(this.owner) && Boolean(resumeSid) && owner === this.owner && resumeSid === this.ownerSid &&
        filename === this.ownerFilename && total === this.ownerTotal && live.checkId(resumeSid);
      return same ? { rc: 0, sid: this.ownerSid } : { rc: -2 };
    }
    const created = this.initSession(filename, total);
    if (created.rc === 0) {
      this.clearIcon();
      this.owner = fit(owner, 65);
      this.ownerSid = created.sid;
      this.ownerFilename = fit(filename, 256);
      this.ownerTotal = total;
      this.meta = { title: '', titleId: '', version: '', kind: '' };
    }
    return created;
  }

  setMetadata(owner, sid, title, titleId, version, kind) {
    if (this.owner && owner === this.owner && sid === this.ownerSid && this.ctx.live.checkId(sid)) {
      this.meta = { title: fit(title, 256), titleId: fit(titleId, 64), version: fit(version, 32), kind: fit(kind, 16) };
    }
  }

  getMetadata(sid) {
    if (this.owner && sid === this.ownerSid && this.ctx.live.checkId(sid)) return this.meta;
    return null;
  }

  setIcon(owner, sid, png) {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (!owner || !sid || !png || png.length < 8 || png.length > ICON_MAX || !png.subarray(0, 8).equals(signature)) return -1;
    if (!this.ownerMatches(owner, sid)) return -1;
    this.icon = Buffer.from(png);
    this.iconSid = sid;
    return 0;
  }

  /**
   * ws_direct_cancel_owned(): cancels the installer when it is installing this
   * session, otherwise tears the session down. -1 when owner/session mismatch.
   */
  cancelOwned(owner, sid) {
    if (!this.ownerMatches(owner, sid)) return -1;
    const status = this.ctx.installer.status;
    const expected = `live:${sid}`;
    if (status.pkg_path !== expected || !status.is_installing || this.ctx.installer.cancelPath(expected) !== 0) this.cancelSession();
    return 0;
  }

  /** ws_direct_cancel_session(): drop the uploader socket and free the session. */
  cancelSession() {
    const uplink = this.uplink;
    if (uplink) {
      this.uplink = null;
      uplink.shutdown();
    }
    this.ctx.live.abort();
    this.ctx.live.destroy();
    this.clearIcon();
  }

  /** ws_direct_finish_session(): "live:<id>" once every segment has been stored. */
  finishSession() {
    const sid = this.ctx.live.sessionId;
    if (this.ctx.live.finish() !== 0) return null;
    return `live:${sid}`;
  }
}

// ───────────────────────── WebSocket connection (ws_upload.c) ─────────────────────────

class WsConn {
  constructor(ctx, socket) {
    this.ctx = ctx;
    this.socket = socket;
    this.id = ++ctx.connSeq;
    this.done = false;
    this.upgraded = false;
    this.handshake = [];
    this.handshakeLen = 0;
    this.chunks = [];
    this.buffered = 0;
    this.pendingSeg = -1;
    this.authorized = false;
    this.authorizedSid = '';
    this.finishReceived = false;
    this.fragOp = 0;
    this.fragOn = false;
    this.fragText = [];
    this.fragTextLen = 0;
    this.fragBin = [];
    this.fragBinTotal = 0;
    this.binaryRxStart = 0;
    this.lastRecvStart = nowMs();
    this.lastRecv = nowMs();
    this.counts = { text: 0, bin: 0, bytes: 0, acks: 0, busy: 0 };
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', () => this.finish());
    socket.on('close', () => this.finish());
    this.armIdle(ctx.wsIdleTimeoutMs);
  }

  // SO_RCVTIMEO: only received bytes count as activity. A silent uploader is
  // tolerated while installer readers are parked on seeks, never otherwise.
  armIdle(ms) {
    clearTimeout(this.idleTimer);
    if (!(ms > 0) || this.done) return;
    this.idleTimer = setTimeout(() => {
      const limit = this.ctx.wsIdleTimeoutMs;
      const idle = nowMs() - this.lastRecv;
      if (idle < limit - 1) return this.armIdle(limit - idle);
      if (this.ctx.live.waiterCount() > 0) return this.armIdle(limit);
      this.ctx.log(`[WS] conn idle timeout after ${this.counts.text} text/${this.counts.bin} bin frames (${this.counts.bytes} bytes)`);
      this.ctx.stats.ws_idle_timeouts++;
      return this.finish();
    }, ms);
    this.idleTimer.unref?.();
  }

  /** shutdown(fd, SHUT_RDWR): abrupt, queued replies are lost. */
  shutdown() {
    this.socket.destroy();
  }

  /** conn_done: a vanished authenticated uploader aborts its session (and cancels its install). */
  finish() {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.idleTimer);
    const ctx = this.ctx;
    let wasUplink = false;
    if (ctx.ws.uplink === this) {
      wasUplink = true;
      ctx.ws.uplink = null;
    }
    if (wasUplink && this.authorized && !this.finishReceived && ctx.live.checkId(this.authorizedSid)) {
      const status = ctx.installer.status;
      const expected = `live:${this.authorizedSid}`;
      ctx.log('[WS] uploader disconnected; aborting its session');
      ctx.stats.uploader_disconnects++;
      if (status.pkg_path !== expected || !status.is_installing || ctx.installer.cancelPath(expected) !== 0) ctx.ws.cancelSession();
    }
    if (this.upgraded) {
      ctx.log(`[WS] connection closed: ${this.counts.text} text/${this.counts.bin} bin frames, ${this.counts.bytes} bytes, ${this.counts.acks} acks, ${this.counts.busy} busy`);
    }
    ctx.wsConns.delete(this);
    this.chunks = [];
    this.fragBin = [];
    // close(fd): queued replies still go out, then the connection ends.
    const socket = this.socket;
    if (!socket.destroyed) {
      socket.end(() => socket.destroy());
      setTimeout(() => socket.destroy(), 2000).unref?.();
    }
  }

  protocolError(reason) {
    this.ctx.log(`[WS] ERROR: ${reason}, closing`);
    this.ctx.stats.ws_protocol_errors++;
    this.finish();
  }

  onData(chunk) {
    if (this.done) return;
    this.lastRecvStart = nowMs();
    this.lastRecv = this.lastRecvStart;
    if (!this.upgraded) {
      this.onHandshake(chunk);
      return;
    }
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    this.drain();
  }

  onHandshake(chunk) {
    this.handshake.push(chunk);
    this.handshakeLen += chunk.length;
    const all = Buffer.concat(this.handshake);
    const head = all.subarray(0, Math.min(all.length, 8191));
    const endAt = head.indexOf('\r\n\r\n');
    if (endAt < 0 && all.length < 8191) return; // keep reading headers
    const reject = (reason) => {
      this.socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      this.ctx.log(`[WS] handshake rejected: ${reason}`);
      this.finish();
    };
    const text = head.toString('latin1');
    const requestLine = /^\s*(\S{1,15})\S*\s+(\S{1,511})/.exec(text);
    const method = requestLine ? requestLine[1] : '';
    const path = requestLine ? requestLine[2] : '';
    const header = (name, max) => {
      const lower = name.toLowerCase();
      for (const line of text.split(/\r\n|\n/)) {
        if (line === '' || line === '\r') break;
        if (line.length > name.length + 1 && line.slice(0, name.length + 1).toLowerCase() === `${lower}:`) {
          return line.slice(name.length + 1).replace(/^[ \t]+/, '').slice(0, max - 1).replace(/[ \t\r\n]+$/, '');
        }
      }
      return null;
    };
    const upgrade = header('Upgrade', 64);
    const key = header('Sec-WebSocket-Key', 256);
    if (endAt < 0 || method !== 'GET' || !path.startsWith('/ws/upload') || !upgrade || !/websocket/i.test(upgrade) || !key) {
      reject(`method='${method}' path='${path.slice(0, 100)}' upgrade=${upgrade ? 1 : 0} key=${key ? 1 : 0}`);
      return;
    }
    const accept = crypto.createHash('sha1').update(key.trim() + WS_GUID).digest('base64');
    this.socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    this.upgraded = true;
    this.handshake = [];
    this.ctx.stats.ws_connections++;
    const rest = all.subarray(endAt + 4);
    this.ctx.log(`[WS] connection upgraded: path='${path.slice(0, 100)}' pipelined=${rest.length}`);
    if (rest.length > 0) {
      this.chunks.push(rest);
      this.buffered += rest.length;
      this.drain();
    }
  }

  peek(n) {
    const first = this.chunks[0];
    if (first.length >= n) return first;
    const out = Buffer.allocUnsafe(Math.min(n, this.buffered));
    let at = 0;
    for (const chunk of this.chunks) {
      at += chunk.copy(out, at, 0, Math.min(chunk.length, out.length - at));
      if (at >= out.length) break;
    }
    return out;
  }

  take(n) {
    const out = Buffer.allocUnsafe(n);
    let at = 0;
    while (at < n) {
      const first = this.chunks[0];
      const m = Math.min(first.length, n - at);
      first.copy(out, at, 0, m);
      at += m;
      if (m === first.length) this.chunks.shift();
      else this.chunks[0] = first.subarray(m);
    }
    this.buffered -= n;
    return out;
  }

  /** Frame loop: ws_direct_frame_decode() + reassembly, one complete frame at a time. */
  drain() {
    while (!this.done && this.buffered >= 2) {
      const head = this.peek(14);
      const b0 = head[0];
      const b1 = head[1];
      if (b0 & 0x70) return this.protocolError(`frame decode failed (buf=${this.buffered})`);
      const opcode = b0 & 0x0f;
      if (opcode > 0x0a || (opcode > 0x02 && opcode < 0x08)) return this.protocolError(`frame decode failed (buf=${this.buffered})`);
      const fin = (b0 & 0x80) !== 0;
      const masked = (b1 & 0x80) !== 0;
      let plen = b1 & 0x7f;
      let hdr = 2;
      if (plen === 126) {
        if (this.buffered < 4) break;
        plen = head.readUInt16BE(2);
        hdr = 4;
      } else if (plen === 127) {
        if (this.buffered < 10) break;
        if (head[2] & 0x80) return this.protocolError(`frame decode failed (buf=${this.buffered})`);
        plen = head.readUInt32BE(2) * 4294967296 + head.readUInt32BE(6);
        hdr = 10;
      }
      if (opcode >= 0x08 && (!fin || plen > 125)) return this.protocolError(`frame decode failed (buf=${this.buffered})`);
      const maskLen = masked ? 4 : 0;
      const frameLen = hdr + maskLen + plen;
      if (this.buffered < frameLen) {
        if (this.binaryRxStart === 0 && (opcode === 0x2 || (opcode === 0x0 && this.fragOp === 0x2))) this.binaryRxStart = this.lastRecvStart;
        if (frameLen > WS_FRAME_CAP) return this.protocolError(`message exceeds ${WS_BIN_MSG_MAX} bytes`);
        break;
      }
      const frame = this.take(frameLen);
      const payload = frame.subarray(hdr + maskLen);
      if (masked) {
        const m0 = frame[hdr];
        const m1 = frame[hdr + 1];
        const m2 = frame[hdr + 2];
        const m3 = frame[hdr + 3];
        const end4 = plen - (plen % 4);
        for (let i = 0; i < end4; i += 4) {
          payload[i] ^= m0;
          payload[i + 1] ^= m1;
          payload[i + 2] ^= m2;
          payload[i + 3] ^= m3;
        }
        const mask = [m0, m1, m2, m3];
        for (let i = end4; i < plen; i++) payload[i] ^= mask[i % 4];
      }
      this.onFrame(opcode, fin, payload);
    }
  }

  onFrame(opcode, fin, payload) {
    const plen = payload.length;
    if (opcode === 0x8) {
      this.sendFrame(0x8, plen > 125 ? Buffer.alloc(0) : payload);
      this.finish();
    } else if (opcode === 0x9) {
      this.sendFrame(0xa, plen > 125 ? Buffer.alloc(0) : payload);
    } else if (opcode === 0xa) {
      // pong: ignored
    } else if (opcode === 0x1 || (opcode === 0x0 && this.fragOp === 0x1)) {
      const isStart = opcode === 0x1;
      if (isStart && this.fragOn) return this.protocolError('interleaved text frame');
      if (!isStart && !this.fragOn) return this.protocolError('stray text continuation');
      if (isStart) {
        this.fragText = [];
        this.fragTextLen = 0;
        this.fragOp = 0x1;
        this.fragOn = true;
      }
      if (this.fragTextLen + plen > WS_TEXT_MAX) return this.protocolError(`text message exceeds ${WS_TEXT_MAX} bytes`);
      this.fragText.push(payload);
      this.fragTextLen += plen;
      if (fin) {
        const message = cBody(this.fragText.length === 1 ? this.fragText[0] : Buffer.concat(this.fragText));
        this.counts.text++;
        this.fragOn = false;
        this.fragText = [];
        this.fragTextLen = 0;
        this.onText(message);
      }
    } else if (opcode === 0x2 || (opcode === 0x0 && this.fragOp === 0x2)) {
      const isStart = opcode === 0x2;
      if (!isStart && !this.fragOn) return this.protocolError('stray binary continuation');
      if (isStart) {
        this.fragOp = 0x2;
        this.fragOn = true;
        this.fragBin = [];
        this.fragBinTotal = 0;
        if (this.binaryRxStart === 0) this.binaryRxStart = this.lastRecvStart;
        if (this.pendingSeg < 0) return this.protocolError('binary without segment header');
      }
      if (this.fragBinTotal + plen > WS_BIN_MSG_MAX) return this.protocolError(`binary message exceeds ${WS_BIN_MSG_MAX} bytes`);
      this.fragBin.push(payload);
      this.fragBinTotal += plen;
      if (fin) {
        // A single-frame message already owns its payload; fragments are joined once.
        const message = this.fragBin.length === 1 ? this.fragBin[0] : Buffer.concat(this.fragBin, this.fragBinTotal);
        this.fragBin = [];
        this.onBinary(message);
        this.pendingSeg = -1;
        this.fragOn = false;
        this.fragBinTotal = 0;
        this.binaryRxStart = 0;
      }
    } else {
      this.protocolError(`bad frame (op=${opcode} frag_op=${this.fragOp})`);
    }
    return undefined;
  }

  sendFrame(opcode, payload) {
    if (this.socket.destroyed) return;
    const n = payload.length;
    let head;
    if (n < 126) {
      head = Buffer.from([0x80 | opcode, n]);
    } else if (n <= 65535) {
      head = Buffer.allocUnsafe(4);
      head[0] = 0x80 | opcode;
      head[1] = 126;
      head.writeUInt16BE(n, 2);
    } else {
      head = Buffer.allocUnsafe(10);
      head[0] = 0x80 | opcode;
      head[1] = 127;
      head.writeUInt32BE(Math.floor(n / 4294967296), 2);
      head.writeUInt32BE(n >>> 0, 6);
    }
    this.socket.write(n ? Buffer.concat([head, payload]) : head);
  }

  sendText(text) {
    this.sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  sendError(error) {
    this.sendText(`{"op":"error","error":${jstr(error)}}`);
  }

  /** handle_text_msg() */
  onText(msg) {
    const ctx = this.ctx;
    const live = ctx.live;
    const op = extractString(msg, 'op', 32);
    if (op === null) return this.sendError('missing op');
    if (op === 'init') {
      const fn = extractString(msg, 'filename', 256);
      const total = wsjNumber(msg, 'total');
      if (fn === null || total === null || total === 0) return this.sendError('init needs filename+total');
      let sid = '';
      let rc;
      if (ctx.ws.owner !== '') {
        const owner = extractString(msg, 'owner', 65);
        const requestedSid = extractString(msg, 'session_id', 64);
        if (owner === null || requestedSid === null || !ctx.ws.ownerMatches(owner, requestedSid)) return this.sendError('Another upload is active');
        if (fn !== ctx.ws.ownerFilename || total !== ctx.ws.ownerTotal) return this.sendError('File does not match session');
        sid = requestedSid;
        rc = 0;
      } else {
        // Legacy un-owned path: only reachable before the first queue-owned session.
        const created = ctx.ws.initSession(fn, total);
        rc = created.rc;
        sid = created.sid || '';
      }
      if (rc === -2) return this.sendError('busy');
      if (rc !== 0) return this.sendError('init failed');
      if (ctx.ws.uplink && ctx.ws.uplink !== this) return this.sendError('Uploader already connected');
      ctx.ws.uplink = this;
      this.authorized = true;
      this.authorizedSid = sid;
      this.sendText(`{"op":"ready","session_id":${jstr(sid)},"offset":${live.resumeOffset()},"demand_window":${live.demandWindow()},"upload_window":2}`);
    } else if (op === 'sender_stats' && this.authorized) {
      ctx.stats.sender_stats++;
    } else if (op === 'ping' && this.authorized) {
      this.sendText('{"op":"pong"}');
    } else if (op === 'status') {
      this.sendText(live.statusJson());
    } else if (op === 'finish') {
      if (!this.authorized || !live.checkId(this.authorizedSid)) return this.sendError('Unauthorized');
      const received = live.active ? live.residentBytes : 0;
      const total = live.active ? live.total : 0;
      const path = ctx.ws.finishSession();
      if (path === null) return this.sendText(`{"op":"error","error":"incomplete","received":${received},"total":${total}}`);
      this.finishReceived = true;
      this.sendText(`{"op":"complete","path":${jstr(path)}}`);
    } else if (op === 'cancel') {
      if (!this.authorized || !live.checkId(this.authorizedSid)) return this.sendError('Unauthorized');
      // Upstream shuts the uplink socket before replying, so "cancelled" never reaches the peer.
      ctx.ws.cancelSession();
      this.sendText('{"op":"cancelled"}');
    } else if (op === 'seg') {
      if (!this.authorized || !live.checkId(this.authorizedSid)) return this.sendError('Unauthorized');
      const at = msg.indexOf('"seg":');
      const seg = at >= 0 ? strtoull(msg.slice(at + 6)) : 0;
      this.pendingSeg = seg <= 0x7fffffff ? seg : -1;
    } else {
      this.sendError('unknown op');
    }
    return undefined;
  }

  /** A whole binary message: exactly one segment, addressed by the preceding "seg" text frame. */
  onBinary(message) {
    const ctx = this.ctx;
    const live = ctx.live;
    const seg = this.pendingSeg;
    const total = live.active ? live.total : 0;
    const segs = total ? Math.ceil(total / SEG) : 0;
    let expected = SEG;
    if (seg < segs && seg === segs - 1) expected = total - seg * SEG;
    if (!this.authorized || !live.checkId(this.authorizedSid) || !live.active || seg >= segs || message.length !== expected) {
      ctx.log(`[WS] binary message rejected (seg=${seg} len=${message.length} session=${live.active ? 1 : 0})`);
      ctx.stats.bad_segments++;
      this.sendError('bad segment');
      return;
    }
    const receiveUs = Math.max(1, Math.round((nowMs() - this.binaryRxStart) * 1000));
    const stored = live.tryWrite(seg * SEG, message);
    if (stored === 0) {
      this.counts.bytes += message.length;
      this.counts.bin++;
      this.counts.acks++;
      ctx.stats.acks++;
      ctx.stats.bytes_received += message.length;
      this.sendText(`{"op":"ack","seg":${seg},"rx_bytes":${message.length},"rx_us":${receiveUs}}`);
    } else if (stored === -2) {
      this.counts.busy++;
      ctx.stats.busy++;
      this.sendText(`{"op":"busy","seg":${seg},"rx_bytes":${message.length},"rx_us":${receiveUs}}`);
    } else {
      ctx.log(`[WS] chunk rejected (seg=${seg} len=${message.length} wr=${stored})`);
      this.sendError('rejected');
    }
  }
}

// ───────────────────────── install queue (install_queue.c) ─────────────────────────

class Queue {
  constructor(ctx) {
    this.ctx = ctx;
    this.jobs = new Array(MAX_JOBS).fill(null);
    this.nextId = 0;
    this.nextOrder = 0;
    this.activeId = 0;
    this.currentRun = 0;
    this.checking = null;
    this.attachInFlight = null;
  }

  find(id) {
    if (!id) return null;
    for (const job of this.jobs) if (job && job.id === id) return job;
    return null;
  }

  hasPending() {
    return this.jobs.some((job) => job && PENDING.has(job.state));
  }

  setState(job, state) {
    const previous = job.state;
    job.state = state;
    if (previous !== state) {
      this.ctx.events.emit('job', job, previous);
      if (!PENDING.has(state)) this.ctx.log(`[QUEUE] job=${job.id} ${previous} -> ${state}${job.error ? ` (${job.error})` : ''}`);
    }
  }

  dependent(job) {
    return job.request.kind === 'update' || job.request.kind === 'dlc';
  }

  /** A base queued later cannot satisfy an earlier job. */
  earlierBase(job) {
    return this.jobs.some((base) => base && base.order < job.order && base.request.kind === 'base' &&
      base.request.title_id === job.request.title_id &&
      ['queued', 'checking', 'preparing', 'installing', 'completed'].includes(base.state));
  }

  revalidateDependents(titleId) {
    if (!titleId) return;
    const installed = this.ctx.checkInstalled(titleId) !== null;
    for (const job of this.jobs) {
      if (!job || !this.dependent(job) || job.request.title_id !== titleId || (job.state !== 'queued' && job.state !== 'blocked')) continue;
      if (!installed && !this.earlierBase(job)) {
        job.error = 'Base is not installed or queued before this package';
        this.setState(job, 'blocked');
      } else if (job.state === 'blocked') {
        job.error = '';
        this.setState(job, 'queued');
      }
    }
  }

  /** install_queue_add(): 0 ok, -1 invalid, -3 full. */
  add(requests) {
    if (!requests.length || requests.length > MAX_JOBS) return { rc: -1 };
    for (const r of requests) {
      if ((!r.owner && (!r.path || r.path.startsWith('live:'))) ||
          (r.owner && (!r.file_key || !r.total_bytes || !r.title_id || !KINDS.has(r.kind) || (r.kind === 'dlc' && !r.content_id)))) {
        return { rc: -1 };
      }
    }
    if (!this.hasPending()) this.currentRun++;
    const keyOf = (r) => (r.owner ? r.file_key : r.path);
    const existingFor = (r) => this.jobs.find((job) => job && PENDING.has(job.state) &&
      job.request.owner === r.owner && keyOf(job.request) === keyOf(r)) || null;
    const freeSlots = this.jobs.filter((job) => !job).length;
    let needed = 0;
    requests.forEach((r, n) => {
      let duplicate = Boolean(existingFor(r));
      for (let i = 0; i < n; i++) if (requests[i].owner === r.owner && keyOf(requests[i]) === keyOf(r)) duplicate = true;
      if (!duplicate) needed++;
    });
    if (freeSlots < needed) return { rc: -3 };
    const ids = [];
    const now = nowMs();
    for (const r of requests) {
      let job = existingFor(r);
      if (!job) {
        job = {
          request: { ...r }, id: ++this.nextId, order: ++this.nextOrder, run_id: this.currentRun, state: 'queued',
          error: '', live_path: '', downloaded: 0, progress: 0, direct_storage: false, waiting_for_disc: false,
          prompt: '', seen: now, selected: 0, checked: 0, finished: 0,
        };
        this.jobs[this.jobs.findIndex((slot) => !slot)] = job;
        this.ctx.log(`[QUEUE] Added job=${job.id} source=${r.owner ? 'browser' : 'file'} package=${keyOf(r).slice(0, 160)}`);
        this.ctx.events.emit('job', job, null);
        // Adding a replacement base moves blocked dependents after it.
        if (r.kind === 'base') {
          for (const blocked of this.jobs) {
            if (blocked && blocked.state === 'blocked' && this.dependent(blocked) && blocked.request.title_id === r.title_id) {
              blocked.order = ++this.nextOrder;
              blocked.error = '';
              this.setState(blocked, 'queued');
            }
          }
        }
      }
      ids.push(job.id);
    }
    return { rc: 0, ids };
  }

  /**
   * install_queue_add_json(): the batch is parsed strictly (SQLite JSON in the
   * original) and admitted atomically. Any malformed entry rejects everything.
   */
  addJson(text) {
    let doc;
    try {
      // SQLite types 7.0 and 7e3 as REAL and the console rejects them for
      // total_bytes; the source text of the number tells them from integers.
      doc = JSON.parse(text, (key, value, context) => (key === 'total_bytes' && typeof value === 'number' &&
        typeof context?.source === 'string' && !/^-?\d+$/.test(context.source) ? 'REAL' : value));
    } catch {
      return { rc: -1 };
    }
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.jobs) || doc.jobs.length === 0) return { rc: -1 };
    const sizes = { path: 512, owner: 65, file_key: 512, title_id: 32, title_name: 256, content_id: 64, kind: 16, version: 32 };
    const requests = [];
    for (const value of doc.jobs) {
      if (requests.length === MAX_JOBS || !value || typeof value !== 'object' || Array.isArray(value)) return { rc: -1 };
      const request = { path: '', owner: '', file_key: '', title_id: '', title_name: '', content_id: '', kind: '', version: '', total_bytes: 0 };
      for (const [field, size] of Object.entries(sizes)) {
        let v = value[field];
        if (v === undefined || v === null) continue;
        if (typeof v === 'object') v = JSON.stringify(v); // json_extract() yields JSON text for containers
        if (typeof v !== 'string' || byteLen(v) >= size || v.includes('\0')) return { rc: -1 };
        request[field] = v;
      }
      let total = value.total_bytes;
      if (total !== undefined && total !== null) {
        if (typeof total === 'boolean') total = total ? 1 : 0; // SQLite reports JSON booleans as integers
        if (typeof total !== 'number' || !Number.isInteger(total) || total < 0 || total > MAX_TOTAL) return { rc: -1 };
        request.total_bytes = total;
      }
      requests.push(request);
    }
    return this.add(requests);
  }

  /** install_queue_cancel(): 0 ok, -1 not pending. The active job only becomes "canceling". */
  cancel(id) {
    const job = this.find(id);
    if (!job || !PENDING.has(job.state)) return -1;
    const active = this.activeId === id;
    job.error = 'Canceled';
    if (!active) job.finished = nowMs();
    this.setState(job, active ? 'canceling' : 'canceled');
    const { owner, title_id: titleId, path } = job.request;
    const livePath = job.live_path;
    if (active) {
      this.ctx.installer.cancelPath(livePath || path);
      if (owner && livePath) this.ctx.ws.cancelOwned(owner, livePath.slice(5));
    }
    this.ctx.log(`[QUEUE] Canceled job=${id}`);
    this.revalidateDependents(titleId);
    return 0;
  }

  retry(id) {
    const job = this.find(id);
    if (!job || !['failed', 'canceled', 'blocked'].includes(job.state)) return -1;
    if (!this.hasPending()) this.currentRun++;
    job.run_id = this.currentRun;
    job.order = ++this.nextOrder;
    job.finished = 0;
    job.error = '';
    job.live_path = '';
    job.downloaded = 0;
    job.progress = 0;
    job.direct_storage = false;
    job.waiting_for_disc = false;
    job.prompt = '';
    job.seen = nowMs();
    this.setState(job, 'queued');
    this.ctx.log(`[QUEUE] Retrying job=${id}`);
    if (job.request.kind === 'base') {
      for (const other of this.jobs) {
        if (other && other.state === 'blocked' && this.dependent(other) && other.request.title_id === job.request.title_id) {
          other.order = ++this.nextOrder;
          other.error = '';
          other.finished = 0;
          this.setState(other, 'queued');
        }
      }
    }
    return 0;
  }

  /** Completed bases stay while a later dependent of the same title is still pending. */
  terminalJobNeeded(job) {
    if (job.request.kind !== 'base') return false;
    if (job.state !== 'submitted' && job.state !== 'completed') return false;
    return this.jobs.some((other) => other && other.order > job.order && PENDING.has(other.state) &&
      this.dependent(other) && other.request.title_id === job.request.title_id);
  }

  remove(job) {
    this.jobs[this.jobs.indexOf(job)] = null;
    this.ctx.events.emit('job-cleared', job);
  }

  clearFinished() {
    for (const job of this.jobs) {
      if (job && !PENDING.has(job.state) && !this.terminalJobNeeded(job)) this.remove(job);
    }
  }

  heartbeat(owner) {
    if (!owner) return;
    const now = nowMs();
    for (const job of this.jobs) if (job && job.request.owner === owner) job.seen = now;
  }

  disconnect(owner) {
    if (!owner) return;
    const ids = this.jobs.filter((job) => job && PENDING.has(job.state) && job.request.owner === owner).map((job) => job.id);
    for (const id of ids) this.cancel(id);
  }

  /** Only the selected browser job may create or attach an upload session. */
  browserSelected(id, owner) {
    const job = this.find(id);
    return Boolean(job && this.activeId === id && job.state === 'preparing' && owner && job.request.owner === owner);
  }

  async attach(id, owner, livePath) {
    if (!livePath || !livePath.startsWith('live:') || !this.ctx.ws.ownerMatches(owner, livePath.slice(5))) return -1;
    if (!this.browserSelected(id, owner)) return -1;
    let release;
    this.attachInFlight = new Promise((resolve) => { release = resolve; });
    let rc;
    try {
      rc = await this.ctx.installer.startLive(livePath, id);
    } finally {
      this.attachInFlight = null;
      release();
    }
    const job = this.find(id);
    if (job) {
      job.live_path = fit(livePath, 80);
      if (rc !== 0) {
        job.error = `Could not start browser install (code ${rc})`;
        job.finished = nowMs();
      }
      this.setState(job, rc === 0 ? 'installing' : 'failed');
    }
    if (rc !== 0) this.ctx.ws.cancelOwned(owner, livePath.slice(5));
    return rc;
  }

  /** install_queue_open_upload(): 0 with a session id, -1 not selected / wrong size, -2 session busy. */
  openUpload(id, owner, filename, total) {
    if (!this.browserSelected(id, owner)) return { rc: -1 };
    const job = this.find(id);
    if (!job || job.request.total_bytes !== total) return { rc: -1 };
    const result = this.ctx.ws.initOwned(filename, total, owner, '');
    if (result.rc === 0) job.live_path = `live:${result.sid}`;
    return result;
  }

  finishCheck() {
    const { id, request } = this.checking;
    this.checking = null;
    const ctx = this.ctx;
    const hasOwner = Boolean(request.owner);
    // File jobs name packages on the console's own drives; the mock has none.
    const parseFailed = !hasOwner;
    const eligibility = parseFailed ? { can_install: false, disabled_reason: '' } : ctx.eligibility(request.title_id, request.kind, request.content_id, request.version);
    const installed = !parseFailed && ctx.checkInstalled(request.title_id) !== null;
    const active = this.find(id);
    if (!active || active.state !== 'checking') {
      if (active && active.state === 'canceling') {
        active.finished = nowMs();
        this.setState(active, 'canceled');
      }
      if (this.activeId === id) this.activeId = 0;
      return;
    }
    const baseReady = installed || this.earlierBase(active);
    const missingBase = this.dependent(active) && !baseReady;
    const reason = eligibility.disabled_reason;
    const baseReason = Boolean(reason) && (reason.includes('Base package is not installed') || reason.includes('Base package installation was aborted'));
    if (parseFailed || missingBase || (!eligibility.can_install && !(baseReady && baseReason))) {
      active.error = parseFailed ? 'Package source unavailable or unreadable. Reconnect the drive/share and retry.'
        : missingBase ? 'Base is not installed or queued before this package' : reason;
      active.finished = nowMs();
      this.activeId = 0;
      this.setState(active, parseFailed ? 'failed' : hasOwner ? 'aborted' : 'canceled');
      if (parseFailed) this.revalidateDependents(request.title_id);
      return;
    }
    active.error = '';
    this.setState(active, 'preparing');
  }

  /** tick(): the 100 ms scheduler pass. */
  tick() {
    const ctx = this.ctx;
    // The original holds the dispatch mutex across an attach; the scheduler waits behind it.
    if (this.attachInFlight) return;
    if (this.checking) {
      if (nowMs() < this.checking.readyAt) return;
      this.finishCheck();
      return;
    }
    const now = nowMs();
    const ttl = ctx.finishedTtlSeconds * 1000;
    const expired = [];
    for (const job of this.jobs) {
      if (!job) continue;
      if (!PENDING.has(job.state)) {
        if (!job.finished || job.finished > now) job.finished = now;
        if (ttl >= 0 && now - job.finished >= ttl && !this.terminalJobNeeded(job)) {
          ctx.log(`[QUEUE] Auto-cleared job=${job.id} outcome=${job.state}`);
          this.remove(job);
          continue;
        }
      }
      if (PENDING.has(job.state) && job.state !== 'canceling' && job.request.owner && now - job.seen > ctx.heartbeatTimeoutMs) expired.push(job.id);
    }
    for (const id of expired) this.cancel(id);

    const active = this.find(this.activeId);
    if (active) {
      // Upstream quirk, kept on purpose: while the owner of the ACTIVE job is
      // stale, every pass re-cancels and returns here, so the job is never
      // finalised. It stays "canceling" (and blocks the queue) until that same
      // owner sends another heartbeat.
      if (active.request.owner && nowMs() - active.seen > ctx.heartbeatTimeoutMs) {
        this.disconnect(active.request.owner);
        return;
      }
      if (active.state === 'preparing') {
        if (active.request.owner && nowMs() - active.selected > ctx.preparingTimeoutMs) this.cancel(active.id);
        return;
      }
      const status = ctx.installer.status;
      const busy = ctx.installer.isBusy();
      active.downloaded = status.downloaded_bytes;
      active.progress = status.progress_percent;
      active.direct_storage = status.is_direct_storage;
      active.waiting_for_disc = status.waiting_for_disc;
      active.prompt = status.prompt_message;
      if (!busy) {
        let next = active.state;
        if (active.state === 'failed') next = 'failed'; // preserve a failed attach
        else if (active.state === 'canceling' || status.status_str === 'canceled') next = 'canceled';
        else if (status.status_str === 'submitted') next = 'submitted';
        else if (status.completed) next = 'completed';
        else next = 'failed';
        if (next === 'failed') active.error = fit(status.prompt_message || 'Installation failed', 256);
        active.finished = nowMs();
        this.activeId = 0;
        ctx.log(`[QUEUE] Finished job=${active.id} outcome=${next} error=${active.error.slice(0, 160)}`);
        this.setState(active, next);
        this.revalidateDependents(active.request.title_id);
      }
      return;
    }
    if (ctx.installer.isBusy()) return;
    let next = null;
    for (const job of this.jobs) {
      if (job && job.state === 'queued' && (!next || job.order < next.order)) next = job;
    }
    if (!next) return;
    next.selected = nowMs();
    next.checked = next.selected;
    this.activeId = next.id;
    this.checking = { id: next.id, request: { ...next.request }, readyAt: nowMs() + ctx.checkingMs };
    this.setState(next, 'checking');
    if (ctx.checkingMs <= 0) this.finishCheck();
  }

  jobJson(job) {
    const r = job.request;
    return `{"id":${job.id},"order":${job.order},"run_id":${job.run_id},"state":"${job.state}","path":${jstr(r.path)},` +
      `"file_key":${jstr(r.file_key)},"source_id":${jstr(r.owner.slice(0, 16))},"title_name":${jstr(r.title_name)},` +
      `"title_id":${jstr(r.title_id)},"kind":${jstr(r.kind)},"error":${jstr(job.error)},"prompt":${jstr(job.prompt)},` +
      `"total_bytes":${r.total_bytes},"downloaded_bytes":${job.downloaded},"progress":${job.progress.toFixed(1)},` +
      `"is_direct_storage":${job.direct_storage},"waiting_for_disc":${job.waiting_for_disc}}`;
  }

  /** install_queue_to_json(): jobs appear in slot order, which is not sorted by id or order. */
  toJson() {
    return `{"active_id":${this.activeId},"jobs":[${this.jobs.filter(Boolean).map((job) => this.jobJson(job)).join(',')}]}`;
  }

  snapshot(job) {
    return {
      ...JSON.parse(this.jobJson(job)), owner: job.request.owner, content_id: job.request.content_id,
      version: job.request.version, live_path: job.live_path,
    };
  }
}

// ───────────────────────── the console ─────────────────────────

class MockConsole {
  constructor(options) {
    const o = options || {};
    this.name = String(o.name ?? 'Mock PS5');
    this.version = String(o.version ?? '1.5.1');
    this.host = String(o.host ?? '127.0.0.1');
    this.requestedPort = Number(o.port ?? 0);
    this.requestedWsPort = Number(o.wsPort ?? 0);
    const slots = o.slots === undefined || o.slots === null ? 64 : Number(o.slots);
    if (!Number.isInteger(slots) || slots < 4 || slots > 4096) throw new RangeError('mock-console: option "slots" must be an integer between 4 and 4096');
    this.slots = slots;
    this.speed = o.speed === undefined || o.speed === null ? 80 * 1024 * 1024 : Number(o.speed);
    if (Number.isNaN(this.speed) || this.speed < 0) throw new TypeError('mock-console: option "speed" must be a non-negative number of bytes per second');
    this.finalizeMs = positive(o.finalizeMs, 1500, 'finalizeMs');
    this.verify = Boolean(o.verify);
    this.finishedTtlSeconds = o.finishedTtlSeconds === undefined || o.finishedTtlSeconds === null ? 3600 : Number(o.finishedTtlSeconds);
    this.heartbeatTimeoutMs = positive(o.heartbeatTimeoutMs, 20000, 'heartbeatTimeoutMs');
    this.preparingTimeoutMs = positive(o.preparingTimeoutMs, 90000, 'preparingTimeoutMs');
    this.wsIdleTimeoutMs = positive(o.wsIdleTimeoutMs, 30000, 'wsIdleTimeoutMs');
    this.liveTimeoutMs = positive(o.liveTimeoutMs, 300000, 'liveTimeoutMs');
    this.headerWaitMs = positive(o.headerWaitMs, 120000, 'headerWaitMs');
    this.seekResendMs = positive(o.seekResendMs, 2000, 'seekResendMs');
    this.tickMs = positive(o.tickMs, 100, 'tickMs') || 100;
    this.checkingMs = positive(o.checkingMs, 100, 'checkingMs');
    this.cancelCleanupMs = positive(o.cancelCleanupMs, 250, 'cancelCleanupMs');
    this.headerRepeats = Math.max(1, Math.round(positive(o.headerRepeats, 3, 'headerRepeats')));
    this.reqsPerHeader = Math.max(1, Math.round(positive(o.reqsPerHeader, 2, 'reqsPerHeader')));
    this.readers = o.readers === undefined || o.readers === null ? null : Math.max(1, Math.min(8, Math.round(Number(o.readers))));
    this.tailProbe = Boolean(o.tailProbe);
    this.log = typeof o.log === 'function' ? o.log : () => {};

    this.storage = storageFrom(o.storage);
    this.installed = {};
    for (const [titleId, version] of Object.entries(o.installed || {})) this.installed[titleId] = normalizeVersion(version) || 'v1.00';
    this.installedDlc = [...(o.installedDlc || [])].map(String);
    this.leftovers = new Set(o.leftovers || []);
    this.partial = new Set(o.partial || []);
    // ELF loader stand-in for PKG Shelf's uninstall payload (null: none).
    this.requestedLoaderPort = o.loaderPort === undefined ? 0 : o.loaderPort;
    this.uninstall = { code: 0, removes: true, delayMs: positive(o.uninstallMs, 300, 'uninstallMs') };
    this.payloads = [];

    this.events = new EventEmitter();
    this.events.setMaxListeners(0);
    this.stats = {
      seeks: 0, acks: 0, busy: 0, evictions: 0, unread_evictions: 0, reloaded_segments: 0, duplicate_segments: 0,
      bad_segments: 0, bytes_received: 0, ws_connections: 0, ws_idle_timeouts: 0, ws_protocol_errors: 0,
      uploader_disconnects: 0, sender_stats: 0, http_requests: 0,
    };
    this.installs = [];
    this.failures = [];
    this.paused = false;
    this.pauseAtPercent = null;
    this.skipToPercent = null;
    this.pendingFailure = null;
    this.closed = false;
    this.connSeq = 0;
    this.wsConns = new Set();

    this.live = new LiveCache(this);
    this.ws = new UploadState(this);
    this.installer = new Installer(this);
    this.queue = new Queue(this);
    // uplink_seek(): seeks from parked readers go to the authenticated uploader only.
    this.live.seekFn = (seg) => {
      this.stats.seeks++;
      this.events.emit('seek', seg);
      if (this.ws.uplink) this.ws.uplink.sendText(`{"op":"seek","seg":${seg}}`);
    };
  }

  // ── installed-application database (app_info.c stand-in) ──

  /** app_info_check_installed(): the installed version, or null. */
  checkInstalled(titleId) {
    if (!titleId || titleId.length < 9 || titleId.length > 16 || !/^[A-Za-z0-9_-]+$/.test(titleId)) return null;
    if (this.partial.has(titleId)) return null;
    if (!Object.hasOwn(this.installed, titleId)) return null;
    return normalizeVersion(this.installed[titleId]) || 'v1.00';
  }

  /** pkg_scanner_check_install_eligibility() + evaluate_install_eligibility() */
  eligibility(titleId, kind, contentId, appVersion) {
    const installedVersion = this.checkInstalled(titleId);
    const isInstalled = installedVersion !== null;
    const out = { can_install: true, disabled_reason: '', is_installed: isInstalled, installed_version: installedVersion || '' };
    const dlcInstalled = kind === 'dlc' && Boolean(contentId) && Boolean(titleId) && this.installedDlc.includes(contentId);
    const hasLeftover = !isInstalled && this.leftovers.has(titleId);
    const partial = !isInstalled && this.partial.has(titleId);
    if (hasLeftover) {
      out.can_install = false;
      out.disabled_reason = 'Leftovers detected on console. Clean up leftovers before installing.';
    } else if (kind !== 'update' && kind !== 'dlc') {
      if (isInstalled) {
        out.can_install = false;
        if (out.installed_version && appVersion) {
          if (compareVersions(out.installed_version, appVersion) < 0) out.can_install = true;
          else out.disabled_reason = 'Installed version is same or newer';
        } else {
          out.disabled_reason = 'Application is already installed';
        }
      }
    } else if (!isInstalled) {
      out.can_install = false;
      out.disabled_reason = partial ? 'Base package installation was aborted. Reinstall base package first.' : 'Base package is not installed';
    } else if (kind === 'update' && out.installed_version && appVersion && compareVersions(out.installed_version, appVersion) >= 0) {
      out.can_install = false;
      out.disabled_reason = 'Installed version is same or newer';
    } else if (kind === 'dlc' && dlcInstalled) {
      out.can_install = false;
      out.disabled_reason = 'DLC is already installed';
    }
    return out;
  }

  /** Mock-only: what the system installer would leave behind once a package is playable. */
  recordInstall(run) {
    const job = this.queue.find(run.jobId);
    const status = this.installer.status;
    const request = job ? job.request : { title_id: status.title_id, kind: status.pkg_kind, content_id: status.content_id, version: status.pkg_version, title_name: status.title_name };
    const kind = KINDS.has(request.kind) ? request.kind : 'base';
    if (kind === 'dlc') {
      if (request.content_id && !this.installedDlc.includes(request.content_id)) this.installedDlc.push(request.content_id);
    } else {
      const version = normalizeVersion(request.version) || 'v1.00';
      const current = Object.hasOwn(this.installed, request.title_id) ? this.installed[request.title_id] : null;
      if (current === null || compareVersions(current, version) < 0) this.installed[request.title_id] = version;
      this.leftovers.delete(request.title_id);
      this.partial.delete(request.title_id);
    }
    // Installed data takes space on the first destination that had room for it.
    const st = this.storage;
    const target = st.internal.free >= run.total ? st.internal
      : st.nvme.available && st.nvme.free >= run.total ? st.nvme
        : /^cusa/i.test(request.title_id) && st.usb.available && st.usb.free >= run.total ? st.usb : st.internal;
    target.free = Math.max(0, target.free - run.total);
    target.used = Math.min(target.total, target.used + run.total);

    const record = {
      jobId: run.jobId, title_id: request.title_id, title_name: request.title_name || status.title_name, kind,
      content_id: request.content_id || '', version: request.version || '', total_bytes: run.total,
      bytesRead: run.unique, bytesServed: run.served, bytesSkipped: run.skipped, seeks: run.seeks, session_id: run.sid,
      parsed: run.parsed.ok ? { title_id: run.parsed.title_id, title_name: run.parsed.title_name, content_id: run.parsed.content_id, app_version: run.parsed.app_version, pkg_type: run.parsed.pkg_type } : null,
      startedAt: run.startedAt, completedAt: Date.now(),
    };
    if (this.verify) record.sha256 = run.hash && run.hashPos === run.total ? run.hash.digest('hex') : null;
    this.installs.push(record);
    this.events.emit('install', record);
  }

  recordFailure(run) {
    const job = this.queue.find(run.jobId);
    const status = this.installer.status;
    const record = {
      jobId: run.jobId, title_id: job ? job.request.title_id : status.title_id, kind: job ? job.request.kind : status.pkg_kind,
      outcome: run.canceled ? 'canceled' : 'failed', error: run.canceled ? 'Installation was canceled' : run.failure,
      total_bytes: run.total, bytesRead: run.unique, bytesServed: run.served, seeks: run.seeks, endedAt: Date.now(),
    };
    this.failures.push(record);
    this.events.emit('install-failed', record);
  }

  // ── controls (mock-only) ──

  setSpeed(bytesPerSecond) {
    const speed = Number(bytesPerSecond);
    if (Number.isNaN(speed) || speed < 0) throw new TypeError('setSpeed: expected a non-negative number of bytes per second');
    this.speed = speed;
    this.installer.tokens = 0;
    this.installer.lastRefill = nowMs();
    this.installer.kick();
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    this.installer.lastRefill = nowMs();
    this.installer.kick();
  }

  pauseAt(percent) {
    const value = Number(percent);
    if (!Number.isFinite(value)) throw new TypeError('pauseAt: expected a progress percentage');
    this.pauseAtPercent = Math.max(0, Math.min(100, value));
  }

  skipTo(percent) {
    const value = Number(percent);
    if (!Number.isFinite(value)) throw new TypeError('skipTo: expected a progress percentage');
    this.skipToPercent = Math.max(0, Math.min(100, value));
    this.installer.applySkip();
  }

  failNext(message, options) {
    if (message === null || message === undefined || message === false) {
      this.pendingFailure = null;
      return;
    }
    const at = options && options.at === 'now' ? 'now' : 'finalize';
    const text = String(message);
    this.pendingFailure = { message: text, at, code: /finaliz/i.test(text) ? -24 : -1 };
    this.installer.kick();
  }

  control(command) {
    const c = command && typeof command === 'object' ? command : {};
    if (c.speed !== undefined && c.speed !== null) this.setSpeed(c.speed);
    if (c.skipTo !== undefined && c.skipTo !== null) this.skipTo(c.skipTo);
    if (c.pauseAt !== undefined && c.pauseAt !== null) this.pauseAt(c.pauseAt);
    if (c.pause === true) this.pause();
    if (c.resume === true || c.pause === false) this.resume();
    if (c.failNext !== undefined) {
      if (c.failNext && typeof c.failNext === 'object') this.failNext(c.failNext.message, c.failNext);
      else this.failNext(c.failNext);
    }
    if (c.installed && typeof c.installed === 'object') {
      for (const key of Object.keys(this.installed)) delete this.installed[key];
      for (const [titleId, version] of Object.entries(c.installed)) this.installed[titleId] = normalizeVersion(version) || 'v1.00';
    }
    if (Array.isArray(c.installedDlc)) this.installedDlc.splice(0, this.installedDlc.length, ...c.installedDlc.map(String));
    if (Array.isArray(c.leftovers)) this.leftovers = new Set(c.leftovers.map(String));
    if (Array.isArray(c.partial)) this.partial = new Set(c.partial.map(String));
    if (c.storage && typeof c.storage === 'object') {
      const current = { internal: this.storage.internal, nvme: this.storage.nvme, usb: this.storage.usb };
      Object.assign(this.storage, storageFrom({ ...current, ...(c.storage.internal || c.storage.nvme || c.storage.usb ? c.storage : { internal: c.storage }) }));
    }
  }

  snapshot() {
    return {
      name: this.name, version: this.version, url: this.url, ws_port: this.wsPort, speed: Number.isFinite(this.speed) ? this.speed : 0,
      paused: this.paused, pause_at: this.pauseAtPercent, skip_to: this.skipToPercent, fail_next: this.pendingFailure ? { message: this.pendingFailure.message, at: this.pendingFailure.at } : null,
      installed: { ...this.installed }, installedDlc: [...this.installedDlc], leftovers: [...this.leftovers], partial: [...this.partial],
      queue: { active_id: this.queue.activeId, jobs: this.queue.jobs.filter(Boolean).map((job) => this.queue.snapshot(job)) },
      installs: this.installs, failures: this.failures, installer: JSON.parse(this.installer.toJson()),
      upload: JSON.parse(this.live.statusJson()), storage: JSON.parse(this.storageJson()), stats: { ...this.stats },
    };
  }

  storageJson() {
    const { internal: i, nvme: n, usb: u } = this.storage;
    return `{"free":${i.free},"total":${i.total},"used":${i.used},"path":"/data","label":"Internal",` +
      `"internal":{"free":${i.free},"total":${i.total},"used":${i.used},"path":"/data","label":"Internal"},` +
      `"nvme":{"available":${n.available},"free":${n.free},"total":${n.total},"used":${n.used},"path":"/mnt/ext1","label":"M.2 NVMe"},` +
      `"usb":{"available":${u.available},"free":${u.free},"total":${u.total},"used":${u.used},"path":"/mnt/ext0","label":"USB"}}`;
  }

  // ── REST (http_server.c) ──

  reply(res, code, body, type = 'application/json', extra = {}) {
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Range',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
      ...extra,
      'Content-Length': payload.length,
    };
    if (type) headers['Content-Type'] = type;
    res.writeHead(code, headers);
    res.end(payload);
  }

  readBody(req, limit) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let oversize = false;
      req.on('data', (chunk) => {
        if (oversize || chunk.length > limit - size) {
          oversize = true;
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      req.on('end', () => resolve({ body: Buffer.concat(chunks, size), oversize }));
      req.on('error', () => resolve({ body: Buffer.alloc(0), oversize: false, broken: true }));
    });
  }

  async handle(req, res) {
    this.stats.http_requests++;
    const method = req.method || 'GET';
    let url = (req.url || '/').split('?')[0];
    try {
      url = decodeURIComponent(url);
    } catch { /* keep the raw path */ }

    if (method === 'OPTIONS') return this.reply(res, 200, '', null);

    let body = Buffer.alloc(0);
    if (method === 'POST') {
      const limit = url === '/api/queue' ? QUEUE_POST_LIMIT : url === '/api/upload/icon' ? ICON_MAX : POST_LIMIT;
      const read = await this.readBody(req, limit);
      if (read.broken) return undefined;
      if (read.oversize) return this.reply(res, 413, '{"error":"Payload Too Large"}');
      body = read.body;
    }
    if (method === 'POST' && !url.startsWith('/__mock/')) this.log(`[HTTP] POST ${url} ${body.length <= 400 && url !== '/api/upload/icon' ? body.toString('utf8') : `(${body.length} bytes)`}`);

    // Mock-only control plane.
    if (url === '/__mock/state' && method === 'GET') return this.reply(res, 200, JSON.stringify(this.snapshot()));
    if (url === '/__mock/control' && method === 'POST') {
      let command;
      try {
        command = JSON.parse(body.toString('utf8') || '{}');
        this.control(command);
      } catch (error) {
        return this.reply(res, 400, JSON.stringify({ success: false, error: String(error?.message || error) }));
      }
      return this.reply(res, 200, JSON.stringify({ success: true, state: this.snapshot() }));
    }

    if (url === '/api/queue' || url.startsWith('/api/queue/')) return this.handleQueue(method, url, body, res);

    if (url.startsWith('/api/upload/')) {
      if (method === 'POST' && url === '/api/upload/icon') {
        const owner = req.headers['x-direct-owner'];
        const sid = req.headers['x-direct-session'];
        const ok = body.length > 0 && Boolean(owner) && Boolean(sid) && this.ws.setIcon(String(owner), String(sid), body) === 0;
        return this.reply(res, ok ? 200 : 400, ok ? '{"success":true}' : '{"success":false}');
      }
      if (method === 'POST' && url === '/api/upload/check') return this.handleCheck(body, res);
      if (method === 'POST' && url === '/api/upload/init') {
        if (this.queue.attachInFlight) await this.queue.attachInFlight;
        return this.handleInit(body, res);
      }
      if (method === 'GET' && url === '/api/upload/status') return this.reply(res, 200, this.live.statusJson());
      if (method === 'POST' && url === '/api/upload/finish') {
        const path = this.ws.finishSession();
        if (path === null) return this.reply(res, 400, `{"success":false,"error":"Upload incomplete","status":${this.live.statusJson()}}`);
        return this.reply(res, 200, `{"success":true,"path":${jstr(path)}}`);
      }
      if (method === 'POST' && url === '/api/upload/cancel') {
        const text = cBody(body);
        const owner = extractString(text, 'owner', 65) ?? '';
        const sid = extractString(text, 'session_id', 64) ?? '';
        const ok = this.ws.cancelOwned(owner, sid) === 0;
        return this.reply(res, ok ? 200 : 409, ok ? '{"success":true}' : '{"success":false,"error":"Session belongs to another window"}');
      }
    }

    if ((method === 'GET' || method === 'HEAD') && (url === '/api/version' || url === '/version')) {
      return this.reply(res, 200, this.version, 'text/plain; charset=utf-8', { 'Cache-Control': 'no-cache, must-revalidate' });
    }
    if (method === 'GET' && url === '/api/storage') return this.reply(res, 200, this.storageJson());
    if (method === 'GET' && (url === '/api/poll' || url === '/api/status')) return this.reply(res, 200, this.installer.toJson());

    // Legacy single-install controls. Uploader-owned jobs never go through these.
    if (method === 'POST' && url === '/api/install') {
      const text = cBody(body);
      const target = extractString(text, 'path', 512) ?? '';
      const update = extractString(text, 'update_path', 512) ?? '';
      if (target === '') return this.reply(res, 400, '{"success":false,"error":"Missing package path"}');
      if (target.startsWith('live:')) return this.reply(res, 500, '{"success":false,"error":"Failed to start live install (code -1)"}');
      const blank = { path: '', owner: '', file_key: '', title_id: '', title_name: '', content_id: '', kind: '', version: '', total_bytes: 0 };
      const added = this.queue.add(update ? [{ ...blank, path: target }, { ...blank, path: update }] : [{ ...blank, path: target }]);
      if (added.rc !== 0) return this.reply(res, 500, `{"success":false,"error":"Failed to install package (code ${added.rc})"}`);
      return this.reply(res, 200, `{"success":true,"message":"${update ? 'Base and update queued' : 'Installation queued'}"}`);
    }
    if (method === 'POST' && url === '/api/cancel') {
      const canceled = this.installer.cancelPath(null) === 0;
      return this.reply(res, 200, canceled ? '{"success":true,"message":"Installation canceled"}' : '{"success":false,"error":"No active installation to cancel"}');
    }
    if (method === 'POST' && url === '/api/detach') return this.reply(res, 200, '{"success":true,"update_skipped":false}');

    return this.reply(res, 404, '{"error":"Not found"}');
  }

  async handleQueue(method, url, bodyBuffer, res) {
    const body = cBody(bodyBuffer);
    const owner = extractString(body, 'owner', 65) ?? '';
    const path = extractString(body, 'path', 80) ?? '';
    const id = extractNumber(body, 'id');
    let rc = -1;
    let response = null;
    if (method === 'GET' && url === '/api/queue') {
      response = this.queue.toJson();
      rc = 0;
    } else if (method === 'POST') {
      // Mutations serialise behind an attach in flight, like the dispatch mutex.
      if (this.queue.attachInFlight && url !== '/api/queue/heartbeat') await this.queue.attachInFlight;
      if (url === '/api/queue') {
        const added = this.queue.addJson(bodyBuffer.toString('utf8'));
        rc = added.rc;
        if (rc === 0) response = `{"success":true,"ids":[${added.ids.join(',')}]}`;
      } else if (url === '/api/queue/cancel') rc = this.queue.cancel(id);
      else if (url === '/api/queue/retry') rc = this.queue.retry(id);
      else if (url === '/api/queue/attach') rc = await this.queue.attach(id, owner, path);
      else if (url === '/api/queue/heartbeat' && owner) { this.queue.heartbeat(owner); rc = 0; }
      else if (url === '/api/queue/disconnect' && owner) { this.queue.disconnect(owner); rc = 0; }
      else if (url === '/api/queue/clear') { this.queue.clearFinished(); rc = 0; }
    }
    const fallback = rc === 0 ? '{"success":true}'
      : rc === -3 ? '{"success":false,"error":"Queue is full. Clear finished entries first."}'
        : rc === -2 ? '{"success":false,"error":"This install is managed by PS5. Use PS5 Notifications."}'
          : '{"success":false,"error":"Invalid queue request or job is no longer available"}';
    return this.reply(res, rc === 0 ? 200 : 400, response ?? fallback);
  }

  handleCheck(bodyBuffer, res) {
    const body = cBody(bodyBuffer);
    const titleId = extractString(body, 'title_id', 32);
    const kind = extractString(body, 'pkg_type', 16);
    const contentId = extractString(body, 'content_id', 64);
    const appVersion = extractString(body, 'app_version', 32);
    // All four keys must be present (an empty string is fine), as on the console.
    if (bodyBuffer.length === 0 || titleId === null || kind === null || contentId === null || appVersion === null ||
        !titleId || !KINDS.has(kind) || (kind === 'dlc' && !contentId)) {
      return this.reply(res, 400, '{"error":"Invalid package metadata"}');
    }
    const e = this.eligibility(titleId, kind, contentId, appVersion);
    return this.reply(res, 200, `{"can_install":${e.can_install},"install_disabled_reason":${jstr(e.disabled_reason)},` +
      `"is_installed":${e.is_installed},"installed_version":${jstr(e.installed_version)}}`);
  }

  handleInit(bodyBuffer, res) {
    const body = cBody(bodyBuffer);
    const fn = extractString(body, 'filename', 256) ?? '';
    const owner = extractString(body, 'owner', 65) ?? '';
    const title = extractString(body, 'title_name', 256) ?? '';
    const titleId = extractString(body, 'title_id', 64) ?? '';
    const version = extractString(body, 'app_version', 32) ?? '';
    const kind = extractString(body, 'pkg_type', 16) ?? '';
    const queueId = extractNumber(body, 'queue_id');
    const total = extractNumber(body, 'total');
    if (fn === '' || total === 0) return this.reply(res, 400, '{"success":false,"error":"filename and total required"}');
    const opened = this.queue.openUpload(queueId, owner, fn, total);
    if (opened.rc === -2) return this.reply(res, 409, '{"success":false,"error":"Another upload is active"}');
    if (opened.rc !== 0) return this.reply(res, 400, '{"success":false,"error":"Cannot start upload session"}');
    this.ws.setMetadata(owner, opened.sid, title, titleId, version, kind);
    return this.reply(res, 200, `{"success":true,"session_id":${jstr(opened.sid)},"offset":${this.live.resumeOffset()},"ws_port":${this.wsPort}}`);
  }

  // ── lifecycle ──

  async listen() {
    this.httpServer = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        this.log(`[HTTP] handler error: ${error?.stack || error}`);
        if (!res.headersSent) this.reply(res, 500, '{"error":"Mock console internal error"}');
        else res.destroy();
      });
    });
    this.wsServer = net.createServer((socket) => {
      if (this.closed) return socket.destroy();
      this.wsConns.add(new WsConn(this, socket));
      return undefined;
    });
    const listen = (server, port) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, this.host, () => {
        server.off('error', reject);
        resolve(server.address().port);
      });
    });
    this.loaderServer = net.createServer((socket) => this.handleLoader(socket));
    try {
      this.port = await listen(this.httpServer, this.requestedPort);
      this.wsPort = await listen(this.wsServer, this.requestedWsPort);
      if (this.requestedLoaderPort !== null) this.loaderPort = await listen(this.loaderServer, this.requestedLoaderPort);
    } catch (error) {
      this.httpServer.close();
      this.wsServer.close();
      this.loaderServer.close();
      throw error;
    }
    const shown = this.host === '0.0.0.0' || this.host === '::' ? '127.0.0.1' : this.host;
    const bracketed = shown.includes(':') ? `[${shown}]` : shown;
    this.url = `http://${bracketed}:${this.port}`;
    this.wsUrl = `ws://${bracketed}:${this.wsPort}/ws/upload`;
    this.timer = setInterval(() => {
      try {
        this.queue.tick();
      } catch (error) {
        this.log(`[QUEUE] tick error: ${error?.stack || error}`);
      }
      this.events.emit('tick');
    }, this.tickMs);
    this.log(`[MOCK] ${this.name}: PKG Manager ${this.version} on ${this.url} (upload socket :${this.wsPort})`);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    if (this.installer.run) this.installer.run.canceled = true;
    this.live.abort();
    this.live.destroy();
    this.installer.kick();
    for (const conn of [...this.wsConns]) conn.finish();
    this.events.emit('closed');
    const shut = (server) => new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeAllConnections?.();
      return undefined;
    });
    await Promise.all([shut(this.httpServer), shut(this.wsServer), shut(this.loaderServer)]);
  }

  // ── ELF loader stand-in (elfldr, port 9021 on a console) ──
  // Takes PKG Shelf's uninstall payload the way the console does: reads the
  // ELF until the sender closes its side, finds the title written after the
  // payload's marker and answers with the payload's lines, after a system log
  // line like the ones the console mixes in. The title disappears from the
  // installed apps shortly after, as the system deletes in the background.
  handleLoader(socket) {
    const chunks = [];
    socket.on('error', () => {});
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const elf = Buffer.concat(chunks);
      const marker = Buffer.from('PKGSHELF-UNINSTALL-TITLE:');
      const at = elf.indexOf(marker);
      if (elf.length < 4 || elf.readUInt32BE(0) !== 0x7f454c46 || at < 0) {
        socket.end('[elfldr.elf] Unknown payload format\n\r\0');
        return;
      }
      const title = elf.toString('latin1', at + marker.length, at + marker.length + 9);
      const { code, removes, delayMs } = this.uninstall;
      this.payloads.push({ title, at: Date.now() });
      const hex = (n) => `0x${(n >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
      const lines = [
        '[SceLncUtil] lnc_util_ipc_client.cpp(382) getAppStatus: LNC_ISOK::0x80940004',
        'PKGSHELF uninstall 1', `PKGSHELF title=${title}`, 'PKGSHELF user=0x00000000', 'PKGSHELF init=0x00000000', `PKGSHELF app=${hex(code)}`,
      ];
      if (code === 0) lines.push('PKGSHELF patch=0x00000000', 'PKGSHELF addcont=0x80A30003');
      lines.push('PKGSHELF done');
      if (code === 0 && removes) {
        setTimeout(() => {
          delete this.installed[title];
          this.installedDlc = this.installedDlc.filter((contentId) => !contentId.includes(`-${title}_`));
          this.events.emit('uninstalled', title);
        }, delayMs).unref?.();
      }
      socket.end(`${lines.join('\n')}\n`);
    });
  }

  waitForJob(id, states, timeoutMs = 30000) {
    const wanted = new Set(Array.isArray(states) ? states : [states]);
    return new Promise((resolve, reject) => {
      const done = (fn, value) => {
        clearTimeout(timer);
        this.events.off('job', onJob);
        this.events.off('job-cleared', onCleared);
        this.events.off('closed', onClosed);
        fn(value);
      };
      const onJob = (job) => {
        if (job.id === id && wanted.has(job.state)) done(resolve, this.queue.snapshot(job));
      };
      const onCleared = (job) => {
        if (job.id !== id) return;
        if (wanted.has('cleared')) done(resolve, { ...this.queue.snapshot(job), state: 'cleared' });
        else done(reject, new Error(`Job ${id} was cleared from the queue while waiting for ${[...wanted].join('/')}`));
      };
      const onClosed = () => done(reject, new Error(`Mock console closed while waiting for job ${id}`));
      const timer = setTimeout(() => {
        const job = this.queue.find(id);
        done(reject, new Error(`Timed out after ${timeoutMs} ms waiting for job ${id} to become ${[...wanted].join('/')}` +
          ` (now: ${job ? `${job.state}${job.error ? `, error "${job.error}"` : ''}` : 'not in the queue'})`));
      }, timeoutMs);
      this.events.on('job', onJob);
      this.events.on('job-cleared', onCleared);
      this.events.on('closed', onClosed);
      const current = this.queue.find(id);
      if (current && wanted.has(current.state)) done(resolve, this.queue.snapshot(current));
      else if (this.closed) onClosed();
    });
  }

  handleObject() {
    const self = this;
    const state = {
      get installed() { return self.installed; },
      get installedDlc() { return self.installedDlc; },
      get queue() { return self.queue.jobs.filter(Boolean).map((job) => self.queue.snapshot(job)); },
      get activeId() { return self.queue.activeId; },
      get installs() { return self.installs; },
      get failures() { return self.failures; },
      get installer() { return JSON.parse(self.installer.toJson()); },
      get upload() { return JSON.parse(self.live.statusJson()); },
      get storage() { return JSON.parse(self.storageJson()); },
      get stats() { return { ...self.stats }; },
      get paused() { return self.paused; },
      get speed() { return self.speed; },
      toJSON() { return self.snapshot(); },
    };
    return {
      url: this.url, wsUrl: this.wsUrl, host: this.host, port: this.port, wsPort: this.wsPort, loaderPort: this.loaderPort, name: this.name, version: this.version,
      state, events: this.events,
      // Uninstall payloads received, and how the next ones are answered:
      // { code } refuses with that code; { removes: false } accepts but keeps the game.
      get payloads() { return self.payloads; },
      setUninstall: (behaviour) => Object.assign(this.uninstall, behaviour),
      setSpeed: (n) => this.setSpeed(n),
      pause: () => this.pause(),
      resume: () => this.resume(),
      pauseAt: (percent) => this.pauseAt(percent),
      skipTo: (percent) => this.skipTo(percent),
      failNext: (message, options) => this.failNext(message, options),
      waitForJob: (id, states, timeoutMs) => this.waitForJob(id, states, timeoutMs),
      close: () => this.close(),
    };
  }
}

/**
 * Start a mock console. Every instance is independent; several can run in one process.
 *
 * Options (all optional):
 *   host ('127.0.0.1'), port (0 = ephemeral), wsPort (0 = ephemeral), name, version ('1.5.1')
 *   storage            { internal:{free,total}, nvme:{free,total}, usb:{free,total} } (or {free,total} for internal)
 *   installed          { [titleId]: 'v01.000.000' }      installedDlc  [contentId, ...]
 *   leftovers/partial  [titleId, ...]                    (the two remaining eligibility refusals)
 *   speed              bytes/s pulled by the simulated installer (default 80 MiB/s; 0 or Infinity = unthrottled)
 *   slots              RAM segment slots, 4..4096 (default 64)
 *   finalizeMs (1500), verify (false), log (function | false), finishedTtlSeconds (3600)
 *   heartbeatTimeoutMs (20000), preparingTimeoutMs (90000), wsIdleTimeoutMs (30000)
 *   liveTimeoutMs (300000), headerWaitMs (120000), seekResendMs (2000)
 *   tickMs (100), checkingMs (100), cancelCleanupMs (250)
 *   headerRepeats (3), reqsPerHeader (2), readers (2, or 1 below 32 slots), tailProbe (false)
 *   loaderPort         ELF loader stand-in for PKG Shelf's uninstall payload (0 = ephemeral, null = none)
 *   uninstallMs        how long an accepted uninstall takes to remove the title (300)
 *
 * The returned handle:
 *   url, wsUrl, host, port, wsPort, loaderPort, name, version
 *   state      live view of the console: installed, installedDlc, queue (job snapshots), activeId,
 *              installs ({ jobId, title_id, kind, bytesRead, sha256?, completedAt, ... } per finished install),
 *              failures, installer (the /api/poll object), upload (the /api/upload/status object),
 *              storage, stats (seeks, acks, busy, evictions, uploader_disconnects, ...), paused, speed
 *   setSpeed(bytesPerSecond), pause(), resume()
 *   payloads           uninstall payloads received ({ title, at })
 *   setUninstall({ code, removes, delayMs })  how the next uninstalls are answered
 *   pauseAt(percent)   pause by itself once the active (or next) install reaches this progress
 *   skipTo(percent)    fast-forward the active (or next) install; skipped bytes count as delivered
 *   failNext(message, { at: 'finalize' | 'now' })   fail the active or next install (null clears the request)
 *   waitForJob(id, states, timeoutMs = 30000)        resolves the job snapshot; 'cleared' can be waited for too
 *   events     EventEmitter: 'job', 'install', 'install-failed', 'seek', 'paused', 'tick', 'closed'
 *   close()
 *
 * @returns {Promise<{url:string, wsUrl:string, host:string, port:number, wsPort:number, state:object,
 *   setSpeed:Function, pause:Function, resume:Function, pauseAt:Function, skipTo:Function, failNext:Function,
 *   waitForJob:Function, close:Function, events:EventEmitter}>}
 */
export async function startMockConsole(options = {}) {
  const mock = new MockConsole(options);
  await mock.listen();
  return mock.handleObject();
}

/** Test-only access to the ported building blocks (see test/mock-console.test.mjs). */
export const internals = { LiveCache, SEG };

// ───────────────────────── CLI ─────────────────────────

const HELP = `Mock PS5 console running PKG Manager (Direct Install: REST + WebSocket upload)

Usage: node tools/mock-console.mjs [options]

  --host <addr>            listen address (default 127.0.0.1; use 0.0.0.0 for the LAN)
  --port <n>               REST port (default 8844, 0 = ephemeral)
  --ws-port <n>            upload WebSocket port (default 18842, 0 = ephemeral)
  --name <text>            label used in logs and /__mock/state (default "Mock PS5")
  --version <x.y.z>        PKG Manager version to report (default 1.5.1)
  --speed <rate>           installer pull rate, e.g. 80MiB, 12MB, 500000 (bytes/s); 0 = unthrottled
  --slots <n>              RAM segment slots, 4..4096 (default 64)
  --finalize-ms <n>        system finalization delay after the transfer (default 1500)
  --installed <ID=ver>     pre-installed title, repeatable (e.g. PPSA10001=v01.000.000)
  --installed-dlc <cid>    pre-installed DLC content id, repeatable
  --storage-free <size>    internal free space (e.g. 448GiB)      --storage-total <size>
  --nvme-free <size>       M.2 free space (enables the M.2 slot)  --nvme-total <size>
  --usb-free <size>        USB extended storage free space        --usb-total <size>
  --verify                 SHA-256 everything the simulated installer reads
  --tail-probe             add a far "table read" before the bulk transfer
  --heartbeat-timeout-ms <n>  owner heartbeat expiry (default 20000)
  --preparing-timeout-ms <n>  time an uploader has to attach (default 90000)
  --ws-idle-timeout-ms <n>    upload socket idle close (default 30000)
  --finished-ttl <seconds>    auto-clear finished jobs (default 3600, negative = never)
  --quiet                  no log output
  --help                   this text

Scripting (mock-only):
  GET  /__mock/state       queue, installed titles, finished installs, counters
  POST /__mock/control     {"speed":1048576,"pause":true,"resume":true,"pauseAt":42,"skipTo":40,
                            "failNext":"Installation timed out during finalization",
                            "installed":{"PPSA10001":"v1.00"},"installedDlc":["..."]}
                           (also: "failNext":{"message":"...","at":"now"}, "leftovers":[ids],
                            "partial":[ids], "storage":{"internal":{"free":n,"total":n}})
`;

function parseSize(text, name) {
  const match = /^\s*([0-9]*\.?[0-9]+)\s*([kmgt]?)(i?)b?(?:\/s)?\s*$/i.exec(String(text));
  if (!match) throw new Error(`${name}: cannot read "${text}" as a size`);
  const unit = { '': 0, k: 1, m: 2, g: 3, t: 4 }[match[2].toLowerCase()];
  const base = match[3] || match[2] ? 1024 : 1;
  return Math.round(Number(match[1]) * base ** unit);
}

async function main(argv) {
  const args = {};
  const multi = new Set(['installed', 'installed-dlc']);
  const flags = new Set(['verify', 'quiet', 'help', 'tail-probe']);
  const known = new Set(['host', 'port', 'ws-port', 'name', 'version', 'speed', 'slots', 'finalize-ms', 'installed', 'installed-dlc',
    'storage-free', 'storage-total', 'nvme-free', 'nvme-total', 'usb-free', 'usb-total', 'verify', 'tail-probe', 'quiet', 'help',
    'heartbeat-timeout-ms', 'preparing-timeout-ms', 'ws-idle-timeout-ms', 'finished-ttl']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h') { args.help = true; continue; }
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument "${arg}" (see --help)`);
    const eq = arg.indexOf('=');
    const key = arg.slice(2, eq < 0 ? undefined : eq);
    if (!known.has(key)) throw new Error(`Unknown option --${key} (see --help)`);
    if (flags.has(key)) { args[key] = true; continue; }
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new Error(`Option --${key} needs a value`);
    if (multi.has(key)) (args[key] ||= []).push(...value.split(',').filter(Boolean));
    else args[key] = value;
  }
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }

  const num = (key) => (args[key] === undefined ? undefined : Number(args[key]));
  const size = (key) => (args[key] === undefined ? undefined : parseSize(args[key], `--${key}`));
  const installed = {};
  for (const entry of args.installed || []) {
    const [titleId, version = 'v01.00'] = entry.split('=');
    installed[titleId] = version;
  }
  const storage = {};
  if (args['storage-free'] !== undefined || args['storage-total'] !== undefined) {
    const total = size('storage-total') ?? REAL_STORAGE.internal.total;
    storage.internal = { total, free: size('storage-free') ?? Math.min(total, REAL_STORAGE.internal.free) };
  }
  for (const slot of ['nvme', 'usb']) {
    if (args[`${slot}-free`] !== undefined || args[`${slot}-total`] !== undefined) {
      const free = size(`${slot}-free`) ?? 0;
      storage[slot] = { free, total: size(`${slot}-total`) ?? Math.max(free, 1024 ** 4) };
    }
  }
  const name = args.name ?? 'Mock PS5';
  const handle = await startMockConsole({
    host: args.host, port: num('port') ?? 8844, wsPort: num('ws-port') ?? 18842, name, version: args.version,
    speed: args.speed === undefined ? undefined : parseSize(args.speed, '--speed'), slots: num('slots'),
    finalizeMs: num('finalize-ms'), installed, installedDlc: args['installed-dlc'] || [], storage,
    verify: Boolean(args.verify), tailProbe: Boolean(args['tail-probe']),
    heartbeatTimeoutMs: num('heartbeat-timeout-ms'), preparingTimeoutMs: num('preparing-timeout-ms'),
    wsIdleTimeoutMs: num('ws-idle-timeout-ms'), finishedTtlSeconds: num('finished-ttl'),
    log: args.quiet ? false : (line) => console.log(`${new Date().toISOString().slice(11, 23)} [${name}] ${line}`),
  });
  console.log(`${name}: PKG Manager ${handle.version} mock listening on ${handle.url} (upload socket ${handle.wsUrl})`);
  const stop = () => handle.close().then(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`mock-console: ${String(error.message).replace(/^mock-console: /, '')}`);
    process.exit(1);
  });
}
