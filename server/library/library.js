// The package catalogue: walks the configured folders for PlayStation (.pkg) and
// Switch (.nsp, .nsz, .xci, .xcz) packages, reads their metadata (PKG Manager's
// parser, switch/parser.js) and keeps a cache keyed by path + size + mtime so
// unchanged files are never read twice.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../store.js';
import { SWITCH_FILE, parseSwitchPackage } from '../switch/parser.js';

const CACHE_VERSION = 2;
const MAX_DEPTH = 16;
export const PACKAGE_FILE = /\.(pkg|nsp|nsz|xci|xcz)$/i;
const MOD_FILE = /^exefs\.nsp$/i; // a game mod's code, not a package
// Raised when switch/parser.js reads more or differently: Switch files are then read again.
const SWITCH_PARSER = 1;
const SKIPPED_DIRECTORIES = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information', '@eaDir', '#recycle', 'lost+found']);

export function packageId(filePath) {
  return crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 16);
}

// PKG Manager derives the platform badge from the title ID prefix. The container
// magic breaks the tie for homebrew and other unusual IDs.
export function platformOf(titleId, container) {
  const id = String(titleId || '').trim().toUpperCase();
  if (id.startsWith('PPSA')) return 'PS5';
  if (id.startsWith('CUSA')) return 'PS4';
  if (container === 'FIH' || container === 'LIH') return 'PS5';
  if (container === 'CNT') return 'PS4';
  return null;
}

async function readContainer(file) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(8), 0, 8, 0);
    if (bytesRead < 4) return '';
    if (buffer[0] === 0x7f) {
      const tag = buffer.toString('latin1', 1, 4);
      if (tag === 'CNT' || tag === 'FIH' || tag === 'LIH') return tag;
    }
    if (bytesRead === 8 && buffer.toString('latin1') === 'PS5MPKG1') return 'MPKG';
    return '';
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => {});
  }
}

export class Library extends EventEmitter {
  #parser;
  #parserInfo;
  #settings;
  #switchKeys;
  #cache;
  #iconDir;
  #packages = new Map();
  #problems = [];
  #roots = [];
  #scanPromise = null;
  #cacheDirty = false; // the catalogue cache is only rewritten when it changed
  #rescanRequested = false;
  #timer = null;
  #stopped = false;
  revision = 1;
  scan = { scanning: false, phase: 'idle', done: 0, total: 0, current: '', startedAt: 0, finishedAt: 0, lastError: '' };

  // switchKeys: a KeyStore (switch/keys.js), or null to go by Switch file names.
  constructor({ dataDir, parser, parserInfo, settings, switchKeys = null }) {
    super();
    this.#switchKeys = switchKeys;
    this.#parser = parser;
    this.#parserInfo = parserInfo;
    this.#settings = settings;
    this.#iconDir = path.join(dataDir, 'icons');
    fs.mkdirSync(this.#iconDir, { recursive: true });
    this.#cache = new JsonStore(path.join(dataDir, 'catalog.json'), { version: CACHE_VERSION, parser: '', entries: {} });
    if (this.#cache.data.version !== CACHE_VERSION || this.#cache.data.parser !== parserInfo.commit) {
      this.#cache.data = { version: CACHE_VERSION, parser: parserInfo.commit, entries: {} };
      this.#cacheDirty = true;
    }
    // Show the last known catalogue immediately; the first scan reconciles it.
    const roots = settings.data.libraryPaths;
    for (const [file, entry] of Object.entries(this.#cache.data.entries)) {
      if (entry.record && roots.some((root) => isInside(root, file))) this.#packages.set(entry.record.id, entry.record);
    }
    this.#roots = roots.map((root) => ({ path: root, exists: true, packages: 0 }));
    this.#countRoots();
  }

  start() {
    this.requestScan();
    this.#schedule();
  }

  async stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    await this.#scanPromise?.catch(() => {});
    this.#cache.flushSync();
  }

  #schedule() {
    clearTimeout(this.#timer);
    const minutes = Number(this.#settings.data.scanIntervalMinutes) || 0;
    if (this.#stopped || minutes <= 0) return;
    this.#timer = setTimeout(() => {
      this.requestScan();
      this.#schedule();
    }, minutes * 60000);
    this.#timer.unref();
  }

  settingsChanged() {
    this.#schedule();
    this.requestScan();
  }

  get(id) { return this.#packages.get(id) || null; }
  all() { return [...this.#packages.values()]; }
  iconFile(hash) {
    if (!/^[a-f0-9]{16,64}$/.test(hash)) return null;
    // Switch packages carry JPEG icons, PlayStation ones PNG.
    const jpeg = path.join(this.#iconDir, `${hash}.jpg`);
    return fs.existsSync(jpeg) ? jpeg : path.join(this.#iconDir, `${hash}.png`);
  }

  snapshot() {
    return {
      revision: this.revision,
      packages: this.all(),
      scan: this.scan,
      roots: this.#roots,
      problems: this.#problems,
    };
  }

  status() {
    return { revision: this.revision, scan: this.scan, packages: this.#packages.size };
  }

  // Coalesces: a request during a scan runs one more pass afterwards.
  requestScan() {
    if (this.#stopped) return;
    if (this.#scanPromise) {
      this.#rescanRequested = true;
      return;
    }
    this.#scanPromise = this.#runScan()
      .catch((error) => {
        this.scan = { ...this.scan, lastError: error.message };
        console.error(`[library] scan failed: ${error.stack || error.message}`);
      })
      .finally(() => {
        this.scan = { ...this.scan, scanning: false, phase: 'idle', current: '', finishedAt: Date.now() };
        this.#scanPromise = null;
        if (this.#cacheDirty) {
          this.#cacheDirty = false;
          this.#cache.touch();
        }
        this.emit('change');
        if (this.#rescanRequested) {
          this.#rescanRequested = false;
          this.requestScan();
        }
      });
  }

  #progress(patch) {
    this.scan = { ...this.scan, ...patch };
    this.emit('progress');
  }

  #countRoots() {
    for (const root of this.#roots) root.packages = 0;
    for (const record of this.#packages.values()) {
      const root = this.#roots.find((entry) => entry.path === record.root);
      if (root) root.packages++;
    }
  }

  async #runScan() {
    const roots = [...this.#settings.data.libraryPaths];
    this.#progress({ scanning: true, phase: 'walking', done: 0, total: 0, current: '', startedAt: Date.now(), lastError: '' });

    const found = new Map(); // path -> { root, size, mtimeMs }
    const rootStates = [];
    for (const root of roots) {
      const state = { path: root, exists: true, packages: 0 };
      rootStates.push(state);
      try {
        const stat = await fs.promises.stat(root);
        if (!stat.isDirectory()) throw new Error('not a directory');
      } catch {
        state.exists = false;
        continue;
      }
      await this.#walk(root, root, 0, new Set(), found);
    }

    const switchKeys = this.#switchKeys?.load() || null;
    const keyMark = switchKeys?.fingerprint || '';
    // Read again after a parser update, and, if keys were missing, once they change.
    const current = (file, cached) => !SWITCH_FILE.test(file) || (cached.parser === SWITCH_PARSER && (!cached.wantsKeys || cached.keys === keyMark));
    const entries = this.#cache.data.entries;
    const packages = new Map();
    const problems = [];
    const pending = [];
    for (const [file, info] of found) {
      const cached = entries[file];
      if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs && (cached.record?.root ?? info.root) === info.root && current(file, cached)) {
        if (cached.record) packages.set(cached.record.id, cached.record);
        else problems.push({ path: file, error: cached.error || 'Unreadable package' });
      } else {
        pending.push([file, info]);
      }
    }
    // A root that is temporarily missing (unmounted share) keeps its cached entries.
    const missingRoots = rootStates.filter((root) => !root.exists).map((root) => root.path);
    for (const [file, entry] of Object.entries(entries)) {
      if (found.has(file)) continue;
      if (entry.record && missingRoots.some((root) => isInside(root, file))) packages.set(entry.record.id, entry.record);
      else {
        delete entries[file];
        this.#cacheDirty = true;
      }
    }

    this.#progress({ phase: 'parsing', done: 0, total: pending.length });
    let changed = packages.size !== this.#packages.size || [...packages.keys()].some((id) => !this.#packages.has(id));
    let lastPublish = Date.now();
    for (const [file, info] of pending) {
      if (this.#stopped) break;
      this.#progress({ current: path.basename(file) });
      const entry = { size: info.size, mtimeMs: info.mtimeMs };
      try {
        if (SWITCH_FILE.test(file)) {
          Object.assign(entry, { parser: SWITCH_PARSER, keys: keyMark });
          entry.record = await this.#inspectSwitch(file, info, switchKeys);
          entry.wantsKeys = Boolean(entry.record.limited);
        } else {
          entry.record = await this.#inspect(file, info);
        }
        packages.set(entry.record.id, entry.record);
      } catch (error) {
        entry.error = error.code === 'EPARSE' ? 'Not a readable PS4/PS5 package' : error.message;
        problems.push({ path: file, error: entry.error });
      }
      entries[file] = entry;
      this.#cacheDirty = true;
      changed = true;
      this.#progress({ done: this.scan.done + 1 });
      // Publish partial results during long first scans so the grid fills in.
      if (Date.now() - lastPublish > 1500) {
        lastPublish = Date.now();
        this.#publish(packages, problems, rootStates, true);
        this.#cache.touch(2000);
      }
    }
    this.#publish(packages, problems, rootStates, changed);
  }

  #publish(packages, problems, rootStates, changed) {
    this.#packages = new Map(packages);
    this.#problems = [...problems];
    this.#roots = rootStates;
    this.#countRoots();
    if (changed) this.revision++;
    this.emit('change');
  }

  async #walk(root, directory, depth, visited, found) {
    if (depth > MAX_DEPTH || this.#stopped) return;
    let real;
    try { real = await fs.promises.realpath(directory); } catch { return; }
    if (visited.has(real)) return; // symlink loop
    visited.add(real);
    let handle;
    try { handle = await fs.promises.opendir(directory); } catch { return; }
    for await (const dirent of handle) {
      const name = dirent.name;
      if (name.startsWith('.')) continue;
      const full = path.join(directory, name);
      let isDirectory = dirent.isDirectory();
      let isFile = dirent.isFile();
      if (dirent.isSymbolicLink()) {
        try {
          const stat = await fs.promises.stat(full);
          isDirectory = stat.isDirectory();
          isFile = stat.isFile();
        } catch { continue; }
      }
      if (isDirectory) {
        if (!SKIPPED_DIRECTORIES.has(name)) await this.#walk(root, full, depth + 1, visited, found);
      } else if (isFile && PACKAGE_FILE.test(name) && !MOD_FILE.test(name) && !found.has(full)) {
        try {
          const stat = await fs.promises.stat(full);
          found.set(full, { root, size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) });
          this.#progress({ total: found.size, current: name });
        } catch {}
      }
    }
  }

  async #saveIcon(picture) {
    const hash = crypto.createHash('sha256').update(picture).digest('hex').slice(0, 32);
    const target = path.join(this.#iconDir, `${hash}.${picture[0] === 0xff ? 'jpg' : 'png'}`);
    if (!fs.existsSync(target)) {
      const temporary = `${target}.${process.pid}.tmp`;
      await fs.promises.writeFile(temporary, picture);
      await fs.promises.rename(temporary, target);
    }
    return hash;
  }

  async #inspectSwitch(file, info, keys) {
    const { icon: picture, format, total_pkg_size, ...meta } = await parseSwitchPackage(file, keys);
    const icon = picture ? await this.#saveIcon(picture) : null;
    return {
      id: packageId(file),
      path: file,
      root: info.root,
      relative: path.relative(info.root, file),
      filename: path.basename(file),
      file_size: info.size,
      total_pkg_size: info.size,
      mtime: Math.floor(info.mtimeMs / 1000),
      ...meta,
      category: '',
      sdk_version: 0,
      container: format,
      platform: 'Switch',
      has_icon: Boolean(icon),
      icon,
      is_multipart: false,
      part_index: 0,
      total_parts: 0,
    };
  }

  async #inspect(file, info) {
    const meta = await this.#parser.parse(file);
    const container = await readContainer(file);
    let icon = null;
    if (meta.has_icon) {
      const png = await this.#parser.readIcon(file, meta).catch(() => null);
      if (png) icon = await this.#saveIcon(png);
    }
    return {
      id: packageId(file),
      path: file,
      root: info.root,
      relative: path.relative(info.root, file),
      filename: path.basename(file),
      file_size: info.size,
      total_pkg_size: meta.total_pkg_size || info.size,
      mtime: Math.floor(info.mtimeMs / 1000),
      title_id: meta.title_id || '',
      title_name: meta.title_name || '',
      localized_titles: meta.localized_titles || {},
      default_language: meta.default_language || '',
      content_id: meta.content_id || '',
      app_version: meta.app_version || '',
      pkg_type: meta.pkg_type || 'unknown',
      category: meta.category || '',
      sdk_version: meta.sdk_version || 0,
      sdk_target: meta.sdk_target || '',
      container,
      platform: platformOf(meta.title_id, container),
      has_icon: Boolean(icon),
      icon,
      icon_offset: meta.icon_offset || 0,
      icon_size: meta.icon_size || 0,
      is_multipart: Boolean(meta.is_multipart),
      part_index: meta.part_index || 0,
      total_parts: meta.total_parts || 0,
    };
  }

  // Deletes cached icons that neither the catalogue nor the install history uses.
  async collectIcons(keep = new Set()) {
    const used = new Set(keep);
    for (const record of this.#packages.values()) if (record.icon) used.add(record.icon);
    for (const entry of Object.values(this.#cache.data.entries)) if (entry.record?.icon) used.add(entry.record.icon);
    let names = [];
    try { names = await fs.promises.readdir(this.#iconDir); } catch {}
    for (const name of names) {
      if (!/\.(png|jpg)$/.test(name) || used.has(name.slice(0, -4))) continue;
      await fs.promises.unlink(path.join(this.#iconDir, name)).catch(() => {});
    }
  }
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}
