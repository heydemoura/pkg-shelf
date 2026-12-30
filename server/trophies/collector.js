// Trophy collection: reads trophy data from a console over its FTP server and
// keeps it in PKG Shelf's data folder.
//
// What a sync reads (all read-only, see docs/trophies.md):
//   /user/home/<user>/username.dat                         console users
//   /system_data/priv/appmeta/<title>/trophy2/npbind.dat   PS5 title -> trophy set
//   /system_data/priv/appmeta/<title>/npbind.dat           PS4 title -> trophy set
//   /user/trophy2/nobackup/conf/<set>/TROPHY.UCP           PS5 set: names, grades, pictures
//   /user/home/<user>/trophy2/nobackup/data/<set>/TRPTITLE.DAT   a user's progress
// PS4 trophy progress lives in an encrypted per-user image and is not read.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPs5, isSwitch } from '../consoles/registry.js';
import { HttpError } from '../http.js';
import { JsonStore } from '../store.js';
import { FtpClient } from './ftp.js';
import { describeSet, pickLanguage, readProgress, readUcpTable, setIdFromNpbind, ucpTableSize, userName } from './formats.js';
import { Shrinker } from './shrinker.js';

const TITLE_ID = /^[A-Z]{4}\d{5}$/;
const SET_DIR = /^NPWR\d{5}_\d{2}$/;
const USER_DIR = /^[0-9a-f]{8}$/;
// The console keeps pictures at 512x512. Saved sizes, with where they show:
const GAME_PICTURE = 256; // set covers, 80-96 px
const TROPHY_PICTURE = 128; // trophy rows, 56 px
// Automatic sync (see setAutoSync).
const AUTO_CHECK_MS = 30_000; // how often to look for consoles that are due
const RETRY_MS = 2 * 60_000; // after a failed sync, e.g. ftpsrv not loaded yet
const VIEW_MIN_AGE_MS = 2 * 60_000; // opening a trophy page syncs data older than this

export class TrophyCollector extends EventEmitter {
  #store;
  #iconDir;
  #consoles;
  #syncs = new Map(); // consoleId -> live status
  #startedAt = new Map(); // consoleId -> when its last sync started
  #wasOnline = new Map(); // consoleId -> online at the last check
  #autoMinutes = 0;
  #autoTimer = null;
  #autoCheckMs;
  #unsavedTimes = false; // sync times newer than the file (see #run)
  revision = 1;

  constructor({ dataDir, consoles, autoCheckMs = AUTO_CHECK_MS }) {
    super();
    this.#consoles = consoles;
    this.#autoCheckMs = autoCheckMs;
    this.#iconDir = path.join(dataDir, 'trophy-icons');
    fs.mkdirSync(this.#iconDir, { recursive: true });
    this.#store = new JsonStore(path.join(dataDir, 'trophies.json'), { sets: {}, consoles: {} });
  }

  iconFile(name) {
    return /^[a-f0-9]{32}$/.test(name) ? path.join(this.#iconDir, `${name}.png`) : null;
  }

  status(consoleId) {
    const saved = this.#store.data.consoles[consoleId];
    const live = this.#syncs.get(consoleId);
    return {
      consoleId,
      syncing: Boolean(live),
      phase: live?.phase || '',
      done: live?.done || 0,
      total: live?.total || 0,
      syncedAt: saved?.syncedAt || 0,
      error: live ? '' : saved?.error || '',
      // Files the last sync could not read; they are read again on the next one.
      skipped: live ? [] : saved?.skipped || [],
    };
  }

  snapshot() {
    const consoles = {};
    for (const entry of this.#consoles.list().filter((item) => isPs5(item))) {
      const saved = this.#store.data.consoles[entry.id];
      consoles[entry.id] = {
        ...this.status(entry.id),
        users: saved?.users || [],
        titles: saved?.titles || {},
        progress: saved?.progress || {},
      };
    }
    return { revision: this.revision, sets: this.#store.data.sets, consoles };
  }

  #changed() {
    this.revision++;
    this.#unsavedTimes = false;
    this.#store.touch();
    this.emit('change');
  }

  #progress(consoleId, patch) {
    const live = this.#syncs.get(consoleId);
    if (!live) return;
    Object.assign(live, patch);
    this.emit('progress', this.status(consoleId));
  }

  // Starts a sync unless one is running, and returns the status.
  // `auto`: a request made for the user (a trophy page was opened). It is
  // skipped when automatic sync is off, the console is offline, or the last
  // sync started less than two minutes ago.
  sync(consoleId, { auto = false } = {}) {
    const console_ = this.#consoles.get(consoleId);
    if (!isPs5(console_)) throw new HttpError(409, isSwitch(console_) ? 'The Switch has no trophies' : 'PS4 trophies can\'t be read');
    if (auto && !(this.#autoMinutes > 0 && console_.status?.online && Date.now() - (this.#startedAt.get(consoleId) || 0) >= VIEW_MIN_AGE_MS)) {
      return this.status(consoleId);
    }
    if (!this.#syncs.has(consoleId)) {
      this.#startedAt.set(consoleId, Date.now());
      this.#syncs.set(consoleId, { phase: 'Connecting', done: 0, total: 0 });
      this.emit('progress', this.status(consoleId));
      void this.#run(console_).finally(() => {
        this.#syncs.delete(consoleId);
        this.emit('progress', this.status(consoleId));
      });
    }
    return this.status(consoleId);
  }

  // Syncs every online console every `minutes` (0 turns automatic sync off),
  // right after a console comes online, and two minutes after a failed sync.
  // The checks are cheap: no console is contacted unless it is due.
  setAutoSync(minutes) {
    this.#autoMinutes = minutes > 0 ? minutes : 0;
    if (!this.#autoMinutes) {
      this.stop();
      return;
    }
    if (this.#autoTimer) return;
    this.#autoTimer = setInterval(() => this.#autoCheck(), this.#autoCheckMs);
    this.#autoTimer.unref();
  }

  get autoMinutes() {
    return this.#autoMinutes;
  }

  stop() {
    clearInterval(this.#autoTimer);
    this.#autoTimer = null;
  }

  #autoCheck() {
    const now = Date.now();
    const every = this.#autoMinutes * 60_000;
    for (const entry of this.#consoles.list().filter((item) => isPs5(item))) {
      const online = Boolean(entry.status?.online);
      const cameOnline = online && this.#wasOnline.get(entry.id) === false;
      this.#wasOnline.set(entry.id, online);
      if (!online || this.#syncs.has(entry.id)) continue;
      const wait = this.#store.data.consoles[entry.id]?.error ? Math.min(RETRY_MS, every) : every;
      if (!cameOnline && now - (this.#startedAt.get(entry.id) || 0) < wait) continue;
      try {
        this.sync(entry.id);
      } catch (error) {
        // A timer must never take the server down (e.g. a console removed meanwhile).
        console.error(`[trophies] automatic sync of ${entry.name}: ${error.message}`);
      }
    }
  }

  async #run(console_) {
    const saved = this.#store.data.consoles[console_.id] ||= { syncedAt: 0, error: '', users: [], titles: {}, progress: {} };
    // Most automatic syncs find nothing new. Those must not rewrite the file
    // (the data folder may be on flash) or make every client fetch it again:
    // only syncedAt moves, and clients get it from the 'progress' event.
    const before = consoleFingerprint(saved);
    const ftp = new FtpClient();
    const shrinker = new Shrinker();
    // One unreadable file skips only itself. Its size and time are not stored,
    // so the next sync reads it again. A lost connection still fails the sync.
    const skipped = [];
    const skip = (file, error) => {
      if (error.unreachable) throw error;
      skipped.push({ file, reason: error.message });
      console.warn(`[trophies] ${console_.name}: skipped ${file}: ${error.message}`);
    };
    try {
      await ftp.connect(console_.host, console_.ftpPort || 2121);
      await this.#readUsers(ftp, console_.id, saved);
      await this.#readTitles(ftp, console_.id, saved);
      await this.#readSets(ftp, console_.id, skip, shrinker);
      await this.#readProgress(ftp, console_.id, saved, skip);
      saved.syncedAt = Date.now();
      saved.error = '';
    } catch (error) {
      saved.error = error.message || 'Trophy sync failed';
      if (!(error instanceof Error) || !('unreachable' in error)) console.error(`[trophies] ${console_.name}: ${error.stack || error}`);
    } finally {
      saved.skipped = skipped;
      await Promise.all([ftp.close(), shrinker.close()]);
      if (consoleFingerprint(saved) !== before) this.#changed();
      else this.#unsavedTimes = true; // written with the next change, or by flush()
    }
  }

  async #readUsers(ftp, consoleId, saved) {
    this.#progress(consoleId, { phase: 'Reading users' });
    const users = [];
    for (const entry of await ftp.list('/user/home')) {
      if (entry.type !== 'dir' || !USER_DIR.test(entry.name)) continue;
      let name = entry.name;
      try { name = userName(await ftp.read(`/user/home/${entry.name}/username.dat`)) || entry.name; } catch {}
      users.push({ id: entry.name, name });
    }
    saved.users = users;
  }

  // Which trophy set each installed title uses. Known titles are not read again.
  async #readTitles(ftp, consoleId, saved) {
    const titles = (await ftp.list('/system_data/priv/appmeta')).filter((entry) => entry.type === 'dir' && TITLE_ID.test(entry.name));
    const unknown = titles.filter((entry) => !(entry.name in saved.titles));
    this.#progress(consoleId, { phase: 'Matching games to trophy sets', done: 0, total: unknown.length });
    for (const entry of unknown) {
      let setId = '';
      for (const file of ['trophy2/npbind.dat', 'npbind.dat']) {
        try {
          setId = setIdFromNpbind(await ftp.read(`/system_data/priv/appmeta/${entry.name}/${file}`, { length: 4096 }));
        } catch (error) {
          if (error.unreachable) throw error;
        }
        if (setId) break;
      }
      saved.titles[entry.name] = setId;
      this.#progress(consoleId, { done: this.#syncs.get(consoleId).done + 1 });
    }
  }

  // Set definitions (PS5): only new or changed sets are read.
  async #readSets(ftp, consoleId, skip, shrinker) {
    let dirs = [];
    try {
      dirs = (await ftp.list('/user/trophy2/nobackup/conf')).filter((entry) => entry.type === 'dir' && SET_DIR.test(entry.name));
    } catch (error) {
      if (error.unreachable) throw error;
      return; // no PS5 trophy sets on this console yet
    }
    const work = [];
    for (const dir of dirs) {
      const files = await ftp.list(`/user/trophy2/nobackup/conf/${dir.name}`);
      const ucp = files.find((entry) => entry.name === 'TROPHY.UCP');
      const stored = this.#store.data.sets[dir.name];
      if (ucp && !(stored && stored.ucpSize === ucp.size && stored.ucpModified === ucp.modified)) work.push([dir.name, ucp]);
    }
    this.#progress(consoleId, { phase: 'Reading trophy lists', done: 0, total: work.length });
    for (const [setId, ucp] of work) {
      try {
        this.#store.data.sets[setId] = await this.#readSet(ftp, setId, ucp, shrinker);
        this.#changed();
      } catch (error) {
        skip(`${setId}/TROPHY.UCP`, error);
      }
      this.#progress(consoleId, { done: this.#syncs.get(consoleId).done + 1 });
    }
  }

  async #readSet(ftp, setId, ucp, shrinker) {
    const file = `/user/trophy2/nobackup/conf/${setId}/TROPHY.UCP`;
    const head = await ftp.read(file, { length: 0x60 });
    const table = readUcpTable(await ftp.read(file, { length: ucpTableSize(head) }));
    const part = async (name) => {
      const entry = table.get(name);
      return entry ? ftp.read(file, { offset: entry.offset, length: entry.size }) : null;
    };
    const conf = JSON.parse((await part('tropconf.json'))?.toString('utf8') || '{}');
    const language = pickLanguage(table, conf.defaultLanguage);
    const meta = language ? JSON.parse((await part(`tropmeta_${language}.json`)).toString('utf8')) : null;
    const set = describeSet({ trophyNpCommId: setId, ...conf }, meta);
    const iconName = [`icon0_${language}.png`, `icon0_${conf.defaultLanguage}.png`, ...[...table.keys()].filter((name) => name.startsWith('icon0'))].find((name) => table.has(name));
    // Pictures are shrunk and saved while the next ones download.
    const saves = [];
    const keep = (png, size, owner) => saves.push(this.#saveIcon(png, size, shrinker).then((name) => { owner.icon = name; }));
    let failure = null;
    try {
      set.icon = '';
      if (iconName) keep(await part(iconName), GAME_PICTURE, set);
      for (const trophy of set.trophies) {
        trophy.icon = '';
        keep(await part(`trop${String(trophy.id).padStart(4, '0')}.png`), TROPHY_PICTURE, trophy);
      }
    } catch (error) {
      failure = error;
    }
    // Wait for every save, even after a failed download, so none fails unobserved.
    const failedSave = (await Promise.allSettled(saves)).find((result) => result.status === 'rejected');
    if (failure || failedSave) throw failure || failedSave.reason;
    return { ...set, language, ucpSize: ucp.size, ucpModified: ucp.modified };
  }

  // Pictures are named after the console's file and the saved size, so one
  // seen before is neither shrunk nor written again.
  async #saveIcon(png, size, shrinker) {
    if (!png || png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) return '';
    const name = crypto.createHash('sha256').update(`${size}\n`).update(png).digest('hex').slice(0, 32);
    const target = path.join(this.#iconDir, `${name}.png`);
    if (!fs.existsSync(target)) {
      const small = await shrinker.shrink(png, size);
      const temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.promises.writeFile(temporary, small);
      await fs.promises.rename(temporary, target);
    }
    return name;
  }

  // Each user's progress; a TRPTITLE.DAT is read again only when it changed.
  async #readProgress(ftp, consoleId, saved, skip) {
    const work = [];
    for (const user of saved.users) {
      const base = `/user/home/${user.id}/trophy2/nobackup/data`;
      let dirs = [];
      try {
        dirs = (await ftp.list(base)).filter((entry) => entry.type === 'dir' && SET_DIR.test(entry.name));
      } catch (error) {
        if (error.unreachable) throw error;
        continue; // this user has no PS5 trophy data
      }
      const known = saved.progress[user.id] ||= {};
      for (const dir of dirs) {
        const file = (await ftp.list(`${base}/${dir.name}`)).find((entry) => entry.name === 'TRPTITLE.DAT');
        const stored = known[dir.name];
        if (file && !(stored && stored.size === file.size && stored.modified === file.modified)) work.push([user.id, dir.name, file]);
      }
      for (const setId of Object.keys(known)) {
        if (!dirs.some((dir) => dir.name === setId)) delete known[setId];
      }
    }
    this.#progress(consoleId, { phase: 'Reading progress', done: 0, total: work.length });
    for (const [userId, setId, file] of work) {
      try {
        const progress = readProgress(await ftp.read(`/user/home/${userId}/trophy2/nobackup/data/${setId}/TRPTITLE.DAT`));
        const earned = {};
        for (const [id, state] of progress.trophies) if (state.earned) earned[id] = state.earnedAt;
        saved.progress[userId][setId] = { size: file.size, modified: file.modified, earned };
      } catch (error) {
        skip(`${userId}/${setId}/TRPTITLE.DAT`, error);
      }
      this.#progress(consoleId, { done: this.#syncs.get(consoleId).done + 1 });
    }
  }

  flush() {
    if (this.#unsavedTimes) {
      this.#unsavedTimes = false;
      this.#store.touch();
    }
    this.#store.flushSync();
  }
}

// What a sync can change for a console, apart from when it last synced.
function consoleFingerprint(saved) {
  return JSON.stringify([saved.users, saved.titles, saved.progress, saved.error, saved.skipped || []]);
}
