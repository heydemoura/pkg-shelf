// PKG metadata read with PKG Manager's own parser, compiled to WebAssembly.
//
// pkg_parser.wasm is upstream's unmodified pkg_parser.c plus bridge.c (see build.sh). The guest
// has no WASI and no filesystem: its only imports are the four functions of `host` below, and
// those only ever read the one file a call was made for, which this module opens read-only.

import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

export const UPSTREAM = Object.freeze({
  name: 'PKG Manager',
  repo: 'https://github.com/itsPLK/ps5-pkg-manager',
  commit: '914311f945d14a555e1c09635346bb069c3368e8',
  version: '1.5.1',
});

const WASM_URL = new URL('./pkg_parser.wasm', import.meta.url);
const WORKER_URL = new URL('./worker.js', import.meta.url);

const ABI = 1; // PKGSHELF_ABI in bridge.c
const GUEST_EXPORTS = ['memory', '_initialize', 'pkgshelf_info', 'pkgshelf_parse', 'pkgshelf_icon', 'pkgshelf_free'];
const GUEST_FD = 3; // the only descriptor the guest ever sees
const WASI_ENOSYS = 52;
const INT64_MAX = 2n ** 63n - 1n;
const NS_PER_SECOND = 1_000_000_000n;
const MAX_ICON_SIZE = 10 * 1024 * 1024; // exclusive, as in pkg_parser_get_icon()
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PKG_TYPES = ['base', 'update', 'dlc'];

// pkg_detail_t as bridge.c has to describe it; the offsets themselves come from the guest.
const FIELD_KINDS = { 1: 'str', 2: 'u32', 3: 'i32', 4: 'u64' };
const NUMBER_SIZES = { u32: 4, i32: 4, u64: 8 };
const DETAIL_FIELDS = {
  path: 'str', filename: 'str', title_id: 'str', title_name: 'str', localized_titles: 'str',
  default_language: 'str', content_id: 'str', app_version: 'str', sdk_version: 'u32',
  file_size: 'u64', total_pkg_size: 'u64', icon_offset: 'u64', icon_size: 'u32', has_icon: 'i32',
  is_valid: 'i32', is_multipart: 'i32', part_index: 'u32', total_parts: 'u32', pkg_type: 'u32',
  pkg_type_str: 'str', category: 'str', mtime: 'u64', blurhash: 'str',
};

function abiError(message) {
  return Object.assign(new Error(`pkg_parser.wasm does not match its host: ${message}`), { code: 'EABI' });
}

function parseError(filePath, reason, cause) {
  const error = new Error(`EPARSE: ${reason}, parse '${filePath}'`, { cause });
  return Object.assign(error, { code: 'EPARSE', path: filePath });
}

function requireRegularFile(filePath, stats) {
  if (stats.isFile()) return;
  const [code, reason] = stats.isDirectory()
    ? ['EISDIR', 'illegal operation on a directory']
    : ['EINVAL', 'not a regular file'];
  throw Object.assign(new Error(`${code}: ${reason}, open '${filePath}'`), { code, syscall: 'open', path: filePath });
}

// Opens the one file a call is about. Nothing but a regular file is ever opened: a FIFO or
// device with a .pkg name would block the thread.
function openPackage(filePath) {
  if (typeof filePath !== 'string' || filePath === '') {
    throw Object.assign(new TypeError('filePath must be a non-empty string'), { code: 'ERR_INVALID_ARG_TYPE' });
  }
  requireRegularFile(filePath, fs.statSync(filePath));
  const fd = fs.openSync(filePath, 'r');
  try {
    const stats = fs.fstatSync(fd, { bigint: true });
    requireRegularFile(filePath, stats);
    const mtime = stats.mtimeNs / NS_PER_SECOND - (stats.mtimeNs % NS_PER_SECOND < 0n ? 1n : 0n);
    return { fd, size: stats.size, mtime, isOpen: false, error: null };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

let wasmModule; // compiled once per thread

// Instantiates the guest and reads how it lays out pkg_detail_t. Throws on any mismatch.
function instantiate(host) {
  wasmModule ??= new WebAssembly.Module(fs.readFileSync(WASM_URL));

  const wasi = {};
  const unused = new Set(Object.keys(host));
  for (const { module, name, kind } of WebAssembly.Module.imports(wasmModule)) {
    if (kind === 'function' && module === 'pkgshelf' && unused.delete(name)) continue;
    if (kind === 'function' && module === 'wasi_snapshot_preview1') {
      // The parser needs no WASI; whatever a libc build still imports fails closed.
      wasi[name] = name === 'proc_exit'
        ? (status) => { throw new Error(`pkg_parser.wasm called proc_exit(${status})`); }
        : () => WASI_ENOSYS;
      continue;
    }
    throw abiError(`unexpected import ${module}.${name}`);
  }
  if (unused.size) throw abiError(`file I/O is not routed through ${[...unused].join(', ')}`);

  const { exports } = new WebAssembly.Instance(wasmModule, { pkgshelf: host, wasi_snapshot_preview1: wasi });
  for (const name of GUEST_EXPORTS) {
    if (!(name in exports)) throw abiError(`missing export ${name}`);
  }
  exports._initialize();

  const memory = Buffer.from(exports.memory.buffer);
  const u32 = (offset) => memory.readUInt32LE(offset);
  const text = (offset) => memory.toString('latin1', offset, memory.indexOf(0, offset));
  const info = exports.pkgshelf_info() >>> 0;
  const [abi, detailSize, fieldCount, fieldsPtr, detailPtr, pathPtr, pathSize, sourceIdPtr] =
    Array.from({ length: 8 }, (_, index) => u32(info + index * 4));
  if (abi !== ABI) throw abiError(`bridge ABI is ${abi}, expected ${ABI}`);

  const fields = new Map();
  for (let index = 0; index < fieldCount; index++) {
    const entry = fieldsPtr + index * 16;
    const name = text(u32(entry));
    const kind = FIELD_KINDS[u32(entry + 4)];
    const offset = u32(entry + 8);
    const size = u32(entry + 12);
    const sizeOk = kind === 'str' ? size > 0 : size === NUMBER_SIZES[kind];
    if (DETAIL_FIELDS[name] !== kind || !sizeOk || offset + size > detailSize || fields.has(name)) {
      throw abiError(`pkg_detail_t.${name} is ${kind}[${size}] at ${offset}, expected ${DETAIL_FIELDS[name]}`);
    }
    fields.set(name, { kind, offset: detailPtr + offset, size });
  }
  const absent = Object.keys(DETAIL_FIELDS).filter((name) => !fields.has(name));
  if (absent.length) throw abiError(`pkg_detail_t lacks ${absent.join(', ')}`);

  return { exports, fields, pathPtr, pathSize, sourceId: text(sourceIdPtr) };
}

function cstring(bytes) {
  const end = bytes.indexOf(0);
  return bytes.toString('utf8', 0, end < 0 ? bytes.length : end);
}

function parseTitles(json) {
  try {
    const titles = JSON.parse(json);
    if (titles && typeof titles === 'object' && !Array.isArray(titles)) return titles;
  } catch {}
  return {};
}

// Same rule as sdkTarget() in PKG Manager's frontend: the top byte is a BCD major version.
function sdkTarget(sdkVersion) {
  const major = sdkVersion >>> 24;
  const tens = major >>> 4;
  const ones = major & 15;
  return major && tens <= 9 && ones <= 9 ? `${tens * 10 + ones}.xx` : '';
}

/**
 * Package metadata, named like the console's /api/packages JSON. Strings are '' when unknown.
 * @typedef {object} PkgMeta
 * @property {string} path the path given to parse()
 * @property {string} filename its basename
 * @property {string} title_id e.g. 'CUSA00001', 'PPSA00001'; 'UNKNOWN' for a bare multipart header
 * @property {string} title_name default title; falls back to title_id, then 'Unknown Package'
 * @property {Record<string, string>} localized_titles locale tag ('en-US', 'pt-BR'...) -> title
 * @property {string} default_language
 * @property {string} content_id
 * @property {string} app_version display string as upstream formats it: 'v01.06', 'v1.03', 'v1.2.3'
 * @property {number} sdk_version PS5 SDK of the main executable (uint32), 0 when unavailable
 * @property {string} sdk_target e.g. '9.xx', '' when unavailable
 * @property {number} file_size bytes of this file
 * @property {number} total_pkg_size bytes of the whole package (differs for multipart parts)
 * @property {number} icon_offset byte offset of icon0.png in this file, 0 without icon
 * @property {number} icon_size
 * @property {boolean} has_icon an icon entry exists; readIcon() still checks that it is a PNG
 * @property {boolean} is_multipart the file is a PS5MPKG1 part
 * @property {number} part_index 1-based, 0 unless multipart
 * @property {number} total_parts
 * @property {'base'|'update'|'dlc'|'unknown'} pkg_type
 * @property {string} category e.g. 'gd', 'gp', 'ac'
 * @property {number} mtime file modification time, in seconds
 */

// Fallbacks follow pkg_scanner.c, which writes the console's JSON.
function toMeta(filePath, detail) {
  const pkgType = cstring(detail.pkg_type_str);
  return {
    path: filePath,
    filename: path.basename(filePath),
    title_id: cstring(detail.title_id),
    title_name: cstring(detail.title_name),
    localized_titles: parseTitles(cstring(detail.localized_titles)),
    default_language: cstring(detail.default_language),
    content_id: cstring(detail.content_id),
    app_version: cstring(detail.app_version),
    sdk_version: detail.sdk_version,
    sdk_target: sdkTarget(detail.sdk_version),
    file_size: Number(detail.file_size),
    total_pkg_size: Number(detail.total_pkg_size > 0n ? detail.total_pkg_size : detail.file_size),
    icon_offset: Number(detail.icon_offset),
    icon_size: detail.icon_size,
    has_icon: detail.has_icon !== 0,
    is_multipart: detail.is_multipart !== 0,
    part_index: detail.part_index,
    total_parts: detail.total_parts,
    pkg_type: PKG_TYPES.includes(pkgType) ? pkgType : 'unknown',
    category: cstring(detail.category),
    mtime: Number(detail.mtime),
  };
}

/**
 * In-thread parser: every call reads the file synchronously. The server uses createPkgParser().
 *
 * parse(filePath) returns the package metadata, or throws an Error with `.code`: an fs code
 * (ENOENT, EACCES, EISDIR, EIO...) when the file cannot be read, 'EPARSE' when PKG Manager's
 * parser rejects it. readIcon(filePath, meta) returns the icon0.png bytes as a Buffer, or null
 * when the range in `meta` is not a PNG inside the file; it throws the same fs errors.
 * Creation itself throws (code 'EABI') if pkg_parser.wasm does not match this file.
 *
 * @returns {{ parse(filePath: string): PkgMeta, readIcon(filePath: string, meta: object): Buffer | null }}
 */
export function createSyncPkgParser() {
  let guest = null;
  let file = null; // what the guest may read, only while a call is running

  const host = {
    open() {
      if (!file || file.isOpen) return -1;
      file.isOpen = true;
      return GUEST_FD;
    },

    // pread(2): a short count means end of file, -1 an error.
    pread(fd, pointer, length, offset) {
      if (fd !== GUEST_FD || !file?.isOpen) return -1;
      pointer >>>= 0;
      length >>>= 0;
      const memory = new Uint8Array(guest.exports.memory.buffer);
      if (length > 0x7fffffff || pointer + length > memory.length ||
          offset < 0n || offset > INT64_MAX - BigInt(length)) return -1;
      let done = 0;
      try {
        while (done < length) {
          const count = fs.readSync(file.fd, memory, pointer + done, length - done, offset + BigInt(done));
          if (count === 0) break;
          done += count;
        }
      } catch (error) {
        file.error ??= error; // rethrown once the guest returns
        return -1;
      }
      return done;
    },

    fstat(fd, pointer) {
      if (fd !== GUEST_FD || !file?.isOpen) return -1;
      const view = new DataView(guest.exports.memory.buffer, pointer >>> 0, 16);
      view.setBigInt64(0, file.size, true);
      view.setBigInt64(8, file.mtime, true);
      return 0;
    },

    close(fd) {
      if (fd !== GUEST_FD || !file?.isOpen) return -1;
      file.isOpen = false;
      return 0;
    },
  };

  // Runs one guest entry point against one file.
  function withFile(filePath, run) {
    const opened = openPackage(filePath);
    try {
      guest ??= instantiate(host);
      file = opened;
      const pathBytes = Buffer.from(guest.exports.memory.buffer, guest.pathPtr, guest.pathSize);
      pathBytes[pathBytes.write(path.resolve(filePath), 0, guest.pathSize - 1, 'utf8')] = 0;
      const result = run(guest);
      if (opened.error) throw opened.error;
      return result;
    } catch (error) {
      guest = null; // its heap may be in any state after a trap: the next call starts afresh
      if (error instanceof WebAssembly.RuntimeError) {
        throw parseError(filePath, `PKG Manager's parser trapped (${error.message})`, error);
      }
      throw error;
    } finally {
      file = null;
      try { fs.closeSync(opened.fd); } catch {}
    }
  }

  // For tests and tools: upstream's return status and the raw pkg_detail_t, whatever the outcome.
  function parseRaw(filePath) {
    return withFile(filePath, ({ exports, fields }) => {
      const status = exports.pkgshelf_parse();
      const memory = Buffer.from(exports.memory.buffer);
      const detail = {};
      for (const [name, { kind, offset, size }] of fields) {
        if (kind === 'str') detail[name] = Buffer.from(memory.subarray(offset, offset + size));
        else if (kind === 'u64') detail[name] = memory.readBigUInt64LE(offset);
        else detail[name] = kind === 'i32' ? memory.readInt32LE(offset) : memory.readUInt32LE(offset);
      }
      return { status, detail };
    });
  }

  function parse(filePath) {
    const { status, detail } = parseRaw(filePath);
    if (status !== 0 || !detail.is_valid) {
      throw parseError(filePath, "not a package PKG Manager's parser can read");
    }
    return toMeta(filePath, detail);
  }

  function readIcon(filePath, meta) {
    const offset = meta?.icon_offset;
    const size = meta?.icon_size;
    if (meta?.has_icon === false || meta?.has_icon === 0 || !Number.isSafeInteger(offset) || offset <= 0 ||
        !Number.isInteger(size) || size < PNG_SIGNATURE.length || size >= MAX_ICON_SIZE) return null;
    return withFile(filePath, ({ exports }) => {
      const pointer = exports.pkgshelf_icon(BigInt(offset), size) >>> 0;
      if (!pointer) return null;
      try {
        const bytes = Buffer.from(exports.memory.buffer, pointer, size);
        // Same guard as icon_has_png_magic() upstream: stale offsets must not be served as image/png.
        if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
        const icon = Buffer.allocUnsafeSlow(size); // its own ArrayBuffer, so the worker can transfer it
        bytes.copy(icon);
        return icon;
      } finally {
        exports.pkgshelf_free(pointer);
      }
    });
  }

  guest = instantiate(host); // a missing or mismatched pkg_parser.wasm fails here, not on first use
  return { parse, readIcon, parseRaw, sourceId: guest.sourceId };
}

/**
 * The same parser in a worker thread, so file reads never block the event loop. Requests are
 * served in order. parse() and readIcon() reject like their sync counterparts throw, or with
 * code 'EWORKER' if the worker died (the next call starts a new one) and 'ECLOSED' after close().
 *
 * @returns {Promise<{
 *   parse(filePath: string): Promise<PkgMeta>,
 *   readIcon(filePath: string, meta: object): Promise<Buffer | null>,
 *   close(): Promise<void>,
 * }>}
 */
export async function createPkgParser() {
  const pending = new Map(); // id -> { resolve, reject }
  let worker = null;
  let lastId = 0;
  let closed = false;

  function rejectAll(error) {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  }

  function spawn() {
    // No CLI flags from the parent: some (--input-type) make a file-based worker fail to start.
    const thread = new Worker(WORKER_URL, { name: 'pkg-parser', execArgv: [] });
    thread.unref(); // only in-flight requests keep the process alive
    const died = (reason, cause) => {
      if (worker !== thread) return;
      worker = null;
      rejectAll(Object.assign(new Error(`PKG parser worker ${reason}`, { cause }), { code: 'EWORKER' }));
    };
    thread.on('message', ({ id, value, error }) => {
      const request = pending.get(id);
      if (!request) return;
      pending.delete(id);
      if (pending.size === 0) thread.unref();
      if (!error) return request.resolve(value);
      const { message, name, ...properties } = error;
      request.reject(Object.assign(name === 'TypeError' ? new TypeError(message) : new Error(message), properties));
    });
    thread.on('error', (error) => died(`failed: ${error?.message ?? error}`, error));
    thread.on('exit', (code) => died(`exited with code ${code}`));
    return thread;
  }

  function request(op, filePath, meta) {
    return new Promise((resolve, reject) => {
      if (closed) {
        reject(Object.assign(new Error('PKG parser is closed'), { code: 'ECLOSED' }));
        return;
      }
      worker ??= spawn();
      const id = ++lastId;
      pending.set(id, { resolve, reject });
      worker.ref();
      try {
        worker.postMessage({ id, op, filePath, meta });
      } catch (error) {
        pending.delete(id);
        if (pending.size === 0) worker.unref();
        reject(error);
      }
    });
  }

  await request('ping'); // surfaces a broken pkg_parser.wasm now

  return {
    parse: (filePath) => request('parse', filePath),
    async readIcon(filePath, meta) {
      const bytes = await request('icon', filePath, meta && {
        has_icon: meta.has_icon, icon_offset: meta.icon_offset, icon_size: meta.icon_size,
      });
      return bytes && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },
    async close() {
      closed = true;
      const thread = worker;
      worker = null;
      rejectAll(Object.assign(new Error('PKG parser is closed'), { code: 'ECLOSED' }));
      if (thread) await thread.terminate();
    },
  };
}
