// Registered consoles: persistence, reachability polling and a per-console cache
// of install eligibility (what PKG Manager answers on /api/upload/check).
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { JsonStore } from '../store.js';
import { HttpError } from '../http.js';
import { ConsoleClient, MIN_PKG_MANAGER, versionAtLeast } from './client.js';

// Consoles are polled often while someone has the interface open and rarely
// otherwise, so an idle server leaves them alone.
const POLL_WATCHED_MS = 12000;
const POLL_IDLE_MS = 90000;
const ELIGIBILITY_TTL_MS = 5 * 60000;
const CHECK_CONCURRENCY = 3;
const CHECK_BACKOFF_MS = 10000; // after a check could not reach the console
const ACTIVE_STATES = new Set(['checking', 'preparing', 'installing', 'canceling']);
const PENDING_STATES = new Set(['queued', 'checking', 'preparing', 'installing', 'canceling', 'blocked']);

function validate(input, existing, selfId) {
  const host = String(input.host ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  let hostname = host;
  let port = input.port === undefined || input.port === '' || input.port === null ? 8844 : Number(input.port);
  // Accept "192.168.0.10:8844" pasted into the address field.
  const withPort = /^([^:\s]+):(\d{1,5})$/.exec(host);
  if (withPort) {
    hostname = withPort[1];
    if (input.port === undefined || input.port === '' || input.port === null) port = Number(withPort[2]);
  }
  if (!hostname) throw new HttpError(400, 'Enter the IP address of the console');
  const validHostname = /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(hostname);
  const looksNumeric = /^[\d.]+$/.test(hostname);
  if (!(net.isIP(hostname) || (validHostname && !looksNumeric))) throw new HttpError(400, `"${hostname}" is not a valid IP address or host name`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Port must be between 1 and 65535');
  const name = String(input.name ?? '').trim().slice(0, 48) || `PS5 (${hostname})`;
  const clash = existing.find((entry) => entry.id !== selfId && entry.host.toLowerCase() === hostname.toLowerCase() && entry.port === port);
  if (clash) throw new HttpError(409, `${clash.name} already uses ${hostname}:${port}`);
  // The console's FTP server (ftpsrv) is used to read trophy data.
  const ftpPort = input.ftpPort === undefined || input.ftpPort === '' || input.ftpPort === null ? 2121 : Number(input.ftpPort);
  if (!Number.isInteger(ftpPort) || ftpPort < 1 || ftpPort > 65535) throw new HttpError(400, 'FTP port must be between 1 and 65535');
  // The console's ELF loader (elfldr) runs the payload that uninstalls games.
  const loaderPort = input.loaderPort === undefined || input.loaderPort === '' || input.loaderPort === null ? 9021 : Number(input.loaderPort);
  if (!Number.isInteger(loaderPort) || loaderPort < 1 || loaderPort > 65535) throw new HttpError(400, 'ELF loader port must be between 1 and 65535');
  return { name, host: hostname, port, ftpPort, loaderPort };
}

function summarizeQueue(queue) {
  const jobs = Array.isArray(queue?.jobs) ? queue.jobs : [];
  const active = jobs.find((job) => job.id === queue.active_id) || jobs.find((job) => ACTIVE_STATES.has(job.state));
  return {
    pending: jobs.filter((job) => PENDING_STATES.has(job.state)).length,
    activity: active ? {
      state: active.state,
      title_name: active.title_name || '',
      title_id: active.title_id || '',
      kind: active.kind || '',
      progress: Number(active.progress) || 0,
      downloaded_bytes: Number(active.downloaded_bytes) || 0,
      total_bytes: Number(active.total_bytes) || 0,
      source_id: active.source_id || '',
    } : null,
  };
}

export class ConsoleRegistry extends EventEmitter {
  #store;
  #library;
  #status = new Map();       // id -> status
  #eligibility = new Map();  // id -> { items: Map, queue: Set, running, revision, updatedAt }
  #timer = null;
  #stopped = false;
  #watched = false;

  constructor({ dataDir, library }) {
    super();
    this.#library = library;
    this.#store = new JsonStore(path.join(dataDir, 'consoles.json'), { consoles: [] });
    library.on('change', () => {
      for (const entry of this.#store.data.consoles) this.#syncEligibility(entry.id, { refreshStale: false });
    });
  }

  start() {
    void this.#poll();
  }

  async #poll() {
    clearTimeout(this.#timer);
    await Promise.allSettled(this.#store.data.consoles.map((entry) => this.refresh(entry.id)));
    if (this.#stopped) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#poll(), this.#watched ? POLL_WATCHED_MS : POLL_IDLE_MS);
    this.#timer.unref();
  }

  // Called when the first browser connects or the last one leaves.
  setWatched(watched) {
    if (this.#watched === watched) return;
    this.#watched = watched;
    if (watched && !this.#stopped) void this.#poll();
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#store.flushSync();
  }

  #entry(id) {
    const entry = this.#store.data.consoles.find((item) => item.id === id);
    if (!entry) throw new HttpError(404, 'Console not found');
    return entry;
  }

  has(id) { return this.#store.data.consoles.some((item) => item.id === id); }
  get(id) { return this.#view(this.#entry(id)); }
  list() { return this.#store.data.consoles.map((entry) => this.#view(entry)); }
  client(id) { return new ConsoleClient(this.#entry(id)); }

  #view(entry) {
    return { ...entry, url: `http://${entry.host}:${entry.port}`, status: this.#status.get(entry.id) || { state: 'unknown', online: false, checkedAt: 0 } };
  }

  create(input) {
    const fields = validate(input, this.#store.data.consoles);
    const entry = { id: crypto.randomBytes(6).toString('hex'), ...fields, createdAt: Date.now() };
    this.#store.data.consoles.push(entry);
    this.#store.touch();
    this.emit('change');
    void this.refresh(entry.id);
    return this.#view(entry);
  }

  update(id, input) {
    const entry = this.#entry(id);
    const fields = validate({ name: entry.name, host: entry.host, port: entry.port, ftpPort: entry.ftpPort, loaderPort: entry.loaderPort, ...input }, this.#store.data.consoles, id);
    const moved = fields.host !== entry.host || fields.port !== entry.port;
    Object.assign(entry, fields);
    this.#store.touch();
    if (moved) {
      this.#status.delete(id);
      this.#eligibility.delete(id);
    }
    this.emit('change');
    void this.refresh(id);
    return this.#view(entry);
  }

  remove(id) {
    this.#entry(id);
    this.#store.data.consoles = this.#store.data.consoles.filter((item) => item.id !== id);
    this.#store.touch();
    this.#status.delete(id);
    this.#eligibility.delete(id);
    this.emit('change');
  }

  // One-off reachability test for an address that is not saved yet.
  async probe(input) {
    const { host, port } = validate({ ...input, name: 'probe' }, []);
    const client = new ConsoleClient({ host, port });
    try {
      const version = await client.version();
      const storage = await client.storage().catch(() => null);
      return { online: true, host, port, version, supported: versionAtLeast(version, MIN_PKG_MANAGER), storage };
    } catch (error) {
      return { online: false, host, port, error: error.message };
    }
  }

  async refresh(id) {
    if (!this.has(id)) return null;
    const client = this.client(id);
    const previous = this.#status.get(id);
    let status;
    try {
      const version = await client.version();
      const [storage, queue] = await Promise.all([client.storage().catch(() => null), client.queue().catch(() => null)]);
      status = {
        state: 'online', online: true, version, supported: versionAtLeast(version, MIN_PKG_MANAGER),
        storage: storage ?? previous?.storage ?? null, error: '', checkedAt: Date.now(), lastSeenAt: Date.now(), ...summarizeQueue(queue),
      };
    } catch (error) {
      status = { state: 'offline', online: false, version: previous?.version || '', storage: previous?.storage || null, error: error.message, checkedAt: Date.now(), lastSeenAt: previous?.lastSeenAt || 0, pending: 0, activity: null };
    }
    if (!this.has(id)) return null;
    this.#status.set(id, status);
    if (status.online) this.#bucket(id).backoffUntil = 0;
    if (status.online && !previous?.online) this.#syncEligibility(id, { force: true });
    else if (status.online) this.#drainEligibility(id);
    if (JSON.stringify(previous) !== JSON.stringify({ ...status, checkedAt: previous?.checkedAt, lastSeenAt: previous?.lastSeenAt })) this.emit('change');
    return status;
  }

  isOnline(id) { return Boolean(this.#status.get(id)?.online); }

  // ---- eligibility -------------------------------------------------------
  #bucket(id) {
    let bucket = this.#eligibility.get(id);
    if (!bucket) {
      bucket = { items: new Map(), queue: new Set(), running: 0, revision: 0, updatedAt: 0, backoffUntil: 0 };
      this.#eligibility.set(id, bucket);
    }
    return bucket;
  }

  // Asked for by the interface: answers from the cache and tops it up, so
  // stale entries are only re-checked while somebody is looking.
  eligibility(id) {
    this.#entry(id);
    const bucket = this.#bucket(id);
    this.#syncEligibility(id);
    return {
      consoleId: id,
      online: this.isOnline(id),
      supported: this.#status.get(id)?.supported !== false,
      refreshing: bucket.running > 0 || (bucket.queue.size > 0 && Boolean(this.#status.get(id)?.supported)),
      revision: bucket.revision,
      updatedAt: bucket.updatedAt,
      items: Object.fromEntries(bucket.items),
    };
  }

  // Queues checks for packages that are new, changed or stale.
  #syncEligibility(id, { force = false, titleId = null, refreshStale = true } = {}) {
    if (!this.has(id)) return;
    const bucket = this.#bucket(id);
    const now = Date.now();
    const known = new Set();
    for (const pkg of this.#library.all()) {
      known.add(pkg.id);
      if (titleId && pkg.title_id !== titleId) continue;
      const current = bucket.items.get(pkg.id);
      const fresh = current && current.key === checkKey(pkg) && (!refreshStale || now - current.checkedAt < ELIGIBILITY_TTL_MS);
      if (force || titleId || !fresh) bucket.queue.add(pkg.id);
    }
    for (const pkgId of bucket.items.keys()) if (!known.has(pkgId)) bucket.items.delete(pkgId);
    this.#drainEligibility(id);
  }

  refreshEligibility(id, options = {}) {
    this.#entry(id);
    this.#syncEligibility(id, { force: !options.titleId, titleId: options.titleId || null });
  }

  #drainEligibility(id) {
    const bucket = this.#bucket(id);
    const status = this.#status.get(id);
    // Retried when the console comes back, or by a later status poll.
    if (!status?.online || !status.supported || Date.now() < bucket.backoffUntil) return;
    while (bucket.running < CHECK_CONCURRENCY && bucket.queue.size) {
      const pkgId = bucket.queue.values().next().value;
      bucket.queue.delete(pkgId);
      const pkg = this.#library.get(pkgId);
      if (!pkg) continue;
      bucket.running++;
      this.#checkOne(id, pkg)
        .then((result) => {
          if (this.#eligibility.get(id) !== bucket) return;
          bucket.items.set(pkg.id, result);
          bucket.updatedAt = Date.now();
          bucket.revision++;
        })
        .catch((error) => {
          if (this.#eligibility.get(id) !== bucket) return;
          if (error.unreachable) {
            // Keep what we know; the next status poll tries again.
            bucket.queue.add(pkg.id);
            bucket.backoffUntil = Date.now() + CHECK_BACKOFF_MS;
            return;
          }
          // The console answered but refused this package: show its reason
          // instead of asking again in a loop.
          bucket.items.set(pkg.id, {
            key: checkKey(pkg), checkedAt: Date.now(), can_install: false,
            install_disabled_reason: error.message || 'The console could not check this package',
            is_installed: false, installed_version: '',
          });
          bucket.updatedAt = Date.now();
          bucket.revision++;
        })
        .finally(() => {
          bucket.running--;
          if (this.#eligibility.get(id) !== bucket) return;
          this.#scheduleEligibilityEvent(id);
          if (!this.#stopped) this.#drainEligibility(id);
        });
    }
  }

  #eventTimers = new Map();
  #scheduleEligibilityEvent(id) {
    if (this.#eventTimers.has(id)) return;
    const timer = setTimeout(() => {
      this.#eventTimers.delete(id);
      this.emit('eligibility', id);
    }, 200);
    timer.unref();
    this.#eventTimers.set(id, timer);
  }

  async #checkOne(id, pkg) {
    const key = checkKey(pkg);
    if (pkg.is_multipart) {
      return { key, checkedAt: Date.now(), can_install: false, install_disabled_reason: 'Multi-part packages cannot be installed directly', is_installed: false, installed_version: '' };
    }
    const answer = await this.client(id).check(checkDetails(pkg));
    return {
      key,
      checkedAt: Date.now(),
      can_install: answer.can_install !== false,
      install_disabled_reason: answer.install_disabled_reason || '',
      is_installed: Boolean(answer.is_installed),
      installed_version: answer.installed_version || '',
    };
  }
}

export function checkDetails(pkg) {
  return {
    title_id: pkg.title_id || '',
    title_name: pkg.title_name || '',
    pkg_type: ['base', 'update', 'dlc'].includes(pkg.pkg_type) ? pkg.pkg_type : 'base',
    content_id: pkg.content_id || '',
    app_version: pkg.app_version || '',
  };
}

function checkKey(pkg) {
  return [pkg.title_id, pkg.pkg_type, pkg.content_id, pkg.app_version, pkg.file_size].join('|');
}
