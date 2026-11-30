// How long each game on the shelf takes to beat, from HowLongToBeat: Main
// Story, Main + Extras and Completionist. Every title is looked up once, in
// the background, and kept in hltb.json; lookups are refreshed now and then
// (HowLongToBeat's times move as players add theirs). Opening a title that has
// not been looked up yet moves it to the front of the line.
//
// HowLongToBeat is asked politely: one search at a time, a few seconds apart,
// and a growing pause when it says "too many searches" or keeps failing.
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { JsonStore } from '../store.js';
import { HttpError } from '../http.js';
import { HltbClient, gameUrl } from './client.js';
import { isGame, pickGame, searchText, searchesFor } from './match.js';

const VERSION = 1;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// When to look a title up again.
const AGAIN = {
  found: 30 * DAY,
  untimed: 3 * DAY, // found, but nobody has submitted times yet (a new release)
  none: 7 * DAY, // not on HowLongToBeat (yet)
  failed: HOUR, // the last attempt failed
};
const PACE_MS = 3000; // between two searches
const IDLE_MS = HOUR; // how often to check for lookups coming due
const MAX_PAUSE_MS = 6 * HOUR;
const FAILURES_BEFORE_PAUSE = 3;
const MEMO_MS = 10 * MINUTE; // the same search for two titles (PS4 + PS5 versions) is made once
const CANDIDATES = 8;
const GENERIC = new Set(['package', 'unknown package']);
const TITLE_ID = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;

const keyOf = (titleId) => String(titleId || '').trim().toUpperCase();
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

// The name to look up: the English one when the package has it.
export function englishTitle(pkg) {
  const localized = pkg.localized_titles || {};
  const keys = Object.keys(localized);
  const key = ['en-US', 'en-GB', 'en'].find((wanted) => localized[wanted]) || keys.find((name) => /^en\b/i.test(name) && localized[name]);
  return String((key && localized[key]) || pkg.title_name || '').trim();
}

// Title ID -> { id, name, platform } for every game on the shelf. Base
// packages name their game, updates too; DLC carry their own names.
export function titlesOf(packages) {
  const rank = { base: 0, update: 1 };
  const titles = new Map();
  for (const pkg of packages) {
    const id = String(pkg.title_id || '').trim().toUpperCase();
    if (!TITLE_ID.test(id) || id === 'UNKNOWN' || !(pkg.pkg_type in rank)) continue;
    if (pkg.is_multipart && pkg.part_index > 1) continue;
    const name = englishTitle(pkg);
    if (!name || GENERIC.has(name.toLowerCase())) continue;
    const current = titles.get(id);
    if (!current || rank[pkg.pkg_type] < current.rank) titles.set(id, { id, name, platform: pkg.platform || null, rank: rank[pkg.pkg_type] });
  }
  return titles;
}

// What PKG Shelf keeps of a game.
function slim(game) {
  return {
    id: game.id, name: game.name, year: game.year || 0, platforms: game.platforms || '',
    main: game.main || 0, plus: game.plus || 0, full: game.full || 0, all: game.all || 0,
    counts: game.counts || { main: 0, plus: 0, full: 0, all: 0 },
  };
}

const timed = (game) => Boolean(game && (game.main || game.plus || game.full));

export class HltbService extends EventEmitter {
  #store;
  #library;
  #settings;
  #client;
  #pace;
  #now;
  #wanted = []; // title IDs someone is looking at: looked up first
  #running = false;
  #stopped = true;
  #timer = null;
  #searching = Promise.resolve();
  #lastSearch = 0;
  #memo = new Map(); // search text -> { at, games }
  #failures = 0; // in a row
  #pauses = 0; // in a row
  #pausedUntil = 0;
  #lastError = '';
  #current = null; // title ID being looked up

  // client: null turns lookups off for good (PKG Shelf started without a HowLongToBeat address).
  constructor({ dataDir, library, settings, client = new HltbClient(), paceMs = PACE_MS, now = Date.now }) {
    super();
    this.#library = library;
    this.#settings = settings;
    this.#client = client;
    this.#pace = paceMs;
    this.#now = now;
    this.#store = new JsonStore(path.join(dataDir, 'hltb.json'), { version: VERSION, titles: {} });
    if (this.#store.data.version !== VERSION || typeof this.#store.data.titles !== 'object') {
      this.#store.data = { version: VERSION, titles: {} };
      this.#store.touch();
    }
  }

  get enabled() {
    return Boolean(this.#client) && this.#settings.data.hltbEnabled !== false;
  }

  start() {
    this.#stopped = false;
    this.#library.on('change', this.#onLibrary);
    this.#kick();
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#library.off('change', this.#onLibrary);
    this.#store.flushSync();
  }

  // Turned on or off in Settings. Off: no more lookups, and the app hides
  // the times; what was looked up stays for when it is turned back on.
  setEnabled(on) {
    this.#settings.data.hltbEnabled = Boolean(on);
    this.#settings.touch();
    this.#emit();
    if (on) this.#kick();
  }

  // ---- what the app sees ---------------------------------------------------

  status() {
    const titles = titlesOf(this.#library.all());
    const now = this.#now();
    let checked = 0;
    let found = 0;
    let due = 0;
    for (const title of titles.values()) {
      const entry = this.#store.data.titles[title.id];
      if (entry?.checkedAt) checked++;
      if (entry?.game) found++;
      if (this.#due(title, entry, now)) due++;
    }
    return {
      enabled: this.enabled,
      titles: titles.size,
      checked,
      found,
      due,
      busy: Boolean(this.#current),
      pausedUntil: this.#pausedUntil > now ? this.#pausedUntil : 0,
      lastError: this.#lastError,
    };
  }

  // One title, as the app shows it. `full` adds the other games the search
  // found, for an admin to pick from.
  view(titleId, { full = false } = {}) {
    titleId = keyOf(titleId);
    const entry = this.#store.data.titles[titleId] || null;
    const game = entry?.game ? { ...entry.game, url: gameUrl(entry.game.id) } : null;
    const state = !this.enabled ? 'off'
      : game ? 'found'
      : entry?.checkedAt && entry.failedAt <= entry.checkedAt ? 'none'
      : entry?.failedAt ? 'failed'
      : 'pending';
    const view = { state, game, checkedAt: entry?.checkedAt || 0, pinned: Boolean(entry?.pinned) };
    if (state === 'failed' || (entry?.failedAt > (entry?.checkedAt || 0))) view.error = entry.error || '';
    if (this.#current === titleId) view.looking = true;
    if (full) view.candidates = (entry?.candidates || []).map((candidate) => ({ ...candidate, url: gameUrl(candidate.id) }));
    return view;
  }

  // Every title on the shelf.
  snapshot() {
    const titles = {};
    for (const id of titlesOf(this.#library.all()).keys()) titles[id] = this.view(id);
    return { status: this.status(), titles };
  }

  // Someone opened this title. With `prioritize` (an admin's visit) it is
  // looked up next if it is due; otherwise (a guest's) this only reads.
  open(titleId, { full = false, prioritize = false } = {}) {
    titleId = keyOf(titleId);
    const title = this.#title(titleId);
    if (prioritize && this.enabled && this.#due(title, this.#store.data.titles[titleId], this.#now())) {
      this.#wanted = [titleId, ...this.#wanted.filter((id) => id !== titleId)].slice(0, 50);
      this.#kick();
    }
    return this.view(titleId, { full });
  }

  // ---- what an admin can do ---------------------------------------------------

  // Looks the title up again now.
  async refresh(titleId) {
    titleId = keyOf(titleId);
    const title = this.#title(titleId);
    this.#assertReady();
    await this.#lookup(title, { fresh: true, rethrow: true });
    return this.view(titleId, { full: true });
  }

  // Searches HowLongToBeat for other text, to find the right game by hand.
  async search(titleId, text) {
    titleId = keyOf(titleId);
    this.#title(titleId);
    this.#assertReady();
    const query = searchText(String(text || '').slice(0, 200));
    if (!query) throw new HttpError(400, 'Type a name to search for');
    let games;
    try {
      games = (await this.#search(query, { fresh: true })).filter(isGame);
    } catch (error) {
      throw httpError(error);
    }
    const entry = this.#entry(titleId);
    entry.candidates = mergeCandidates(games.map(slim), entry.candidates);
    this.#save(titleId);
    return games.slice(0, CANDIDATES).map((game) => ({ ...slim(game), url: gameUrl(game.id) }));
  }

  // The game an admin picked (from the candidates), `null` for "not on
  // HowLongToBeat", or `'auto'` to let PKG Shelf choose again.
  async choose(titleId, gameId) {
    titleId = keyOf(titleId);
    const title = this.#title(titleId);
    const entry = this.#entry(titleId);
    if (gameId === 'auto') {
      Object.assign(entry, { pinned: false, game: null, checkedAt: 0, failedAt: 0, error: '' });
      this.#save(titleId);
      // Now if HowLongToBeat lets us; otherwise the background lookups get to it.
      if (this.enabled && this.#pausedUntil <= this.#now()) await this.#lookup(title, { fresh: true });
      else this.#kick();
      return this.view(titleId, { full: true });
    }
    if (gameId === null) {
      Object.assign(entry, { name: title.name, game: null, pinned: true, checkedAt: this.#now(), failedAt: 0, error: '' });
    } else {
      const game = (entry.candidates || []).find((candidate) => candidate.id === Number(gameId));
      if (!game) throw new HttpError(404, 'Pick one of the games the search found');
      Object.assign(entry, { name: title.name, game, pinned: true, checkedAt: this.#now(), failedAt: 0, error: '' });
    }
    this.#save(titleId);
    return this.view(titleId, { full: true });
  }

  // ---- the background lookups ---------------------------------------------

  #onLibrary = () => {
    if (!this.#library.scan.scanning) this.#kick();
  };

  #kick() {
    if (this.#stopped || this.#running || !this.enabled) return;
    clearTimeout(this.#timer);
    this.#timer = null;
    void this.#pump();
  }

  #later(ms) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#kick();
    }, Math.max(1000, ms));
    this.#timer.unref?.();
  }

  async #pump() {
    this.#running = true;
    try {
      while (!this.#stopped && this.enabled) {
        const wait = this.#pausedUntil - this.#now();
        if (wait > 0) {
          this.#later(wait);
          return;
        }
        const title = this.#next();
        if (!title) {
          this.#later(IDLE_MS);
          return;
        }
        await this.#lookup(title).catch(() => {});
      }
    } finally {
      this.#running = false;
      this.#emit();
    }
  }

  // The next title to look up: one someone is looking at, else the first due.
  #next() {
    const titles = titlesOf(this.#library.all());
    const now = this.#now();
    while (this.#wanted.length) {
      const title = titles.get(this.#wanted.shift());
      if (title && this.#due(title, this.#store.data.titles[title.id], now)) return title;
    }
    for (const title of titles.values()) if (this.#due(title, this.#store.data.titles[title.id], now)) return title;
    return null;
  }

  #due(title, entry, now) {
    if (!entry) return true;
    if (entry.failedAt > entry.checkedAt && now - entry.failedAt < AGAIN.failed) return false;
    if (entry.pinned) return Boolean(entry.game) && now - entry.checkedAt > AGAIN.found; // keeps the times of the chosen game fresh
    if (entry.name !== title.name || !entry.checkedAt) return true;
    const age = now - entry.checkedAt;
    if (!entry.game) return age > AGAIN.none;
    return age > (timed(entry.game) ? AGAIN.found : AGAIN.untimed);
  }

  async #lookup(title, { fresh = false, rethrow = false } = {}) {
    this.#current = title.id;
    this.#emit(title.id);
    const entry = this.#entry(title.id);
    const pinned = entry.pinned && entry.game ? entry.game : null;
    try {
      let pick = null;
      const candidates = [];
      for (const text of pinned ? [searchText(pinned.name)] : searchesFor(title.name)) {
        const games = (await this.#search(text, { fresh })).filter(isGame);
        for (const game of games) if (!candidates.some((other) => other.id === game.id)) candidates.push(slim(game));
        pick = pinned ? games.find((game) => game.id === pinned.id) || null : pickGame(title.name, games, { platform: title.platform })?.game || null;
        if (pick) break;
      }
      // Stopped, or an admin picked a game meanwhile: that choice stands.
      if (this.#stopped || (entry.pinned && !pinned)) return;
      if (pinned && !pick) pick = pinned; // gone from the search: keep what was chosen
      Object.assign(entry, {
        name: title.name,
        game: pick ? slim(pick) : null,
        candidates: mergeCandidates(candidates, pinned ? entry.candidates : []),
        checkedAt: this.#now(),
        failedAt: 0,
        error: '',
      });
      this.#save(title.id);
    } catch (error) {
      if (this.#stopped) return;
      Object.assign(entry, { failedAt: this.#now(), error: error.message });
      this.#save(title.id);
      if (rethrow) throw httpError(error);
    } finally {
      if (this.#current === title.id) this.#current = null;
    }
  }

  // One search at a time, PACE_MS apart; failures pause the background work.
  #search(text, { fresh = false } = {}) {
    const run = this.#searching.then(async () => {
      const now = this.#now();
      for (const [key, value] of this.#memo) if (now - value.at > MEMO_MS) this.#memo.delete(key);
      const memo = this.#memo.get(text.toLowerCase());
      if (memo && !fresh) return memo.games;
      const wait = this.#lastSearch + this.#pace - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        const games = await this.#client.search(text);
        this.#memo.set(text.toLowerCase(), { at: this.#now(), games });
        this.#failures = 0;
        this.#pauses = 0;
        this.#lastError = '';
        return games;
      } catch (error) {
        this.#failures++;
        this.#lastError = error.message;
        if (error.rateLimited || this.#failures >= FAILURES_BEFORE_PAUSE) {
          const pause = Math.min(MAX_PAUSE_MS, Math.max((error.retryAfter || 0) * 1000, 5 * MINUTE * 2 ** this.#pauses));
          this.#pauses++;
          this.#failures = 0;
          this.#pausedUntil = this.#now() + pause;
          console.warn(`[hltb] ${error.message}; pausing lookups for ${Math.round(pause / MINUTE)} min`);
        }
        throw error;
      } finally {
        this.#lastSearch = Date.now();
      }
    });
    this.#searching = run.catch(() => {});
    return run;
  }

  #assertReady() {
    if (!this.enabled) throw new HttpError(409, 'Game lengths are turned off in Settings');
    const wait = this.#pausedUntil - this.#now();
    if (wait > 0) throw new HttpError(429, `HowLongToBeat asked to slow down. Try again in ${Math.ceil(wait / MINUTE)} min.`, { retryAfter: Math.ceil(wait / 1000) });
  }

  #title(titleId) {
    const title = titlesOf(this.#library.all()).get(titleId);
    if (!title) throw new HttpError(404, 'Title not found');
    return title;
  }

  #entry(titleId) {
    const titles = this.#store.data.titles;
    titles[titleId] ||= { name: '', game: null, candidates: [], pinned: false, checkedAt: 0, failedAt: 0, error: '' };
    return titles[titleId];
  }

  #save(titleId) {
    this.#store.touch(1000);
    this.#emit(titleId);
  }

  #emit(titleId = null) {
    this.emit('change', { status: this.status(), titles: titleId ? { [titleId]: this.view(titleId) } : {} });
  }
}

// What the app is told when HowLongToBeat could not be asked.
function httpError(error) {
  if (error instanceof HttpError) return error;
  return error.rateLimited ? new HttpError(429, 'HowLongToBeat asked to slow down. Try again in a few minutes.') : new HttpError(502, error.message);
}

function mergeCandidates(first, rest = []) {
  const result = [];
  for (const game of [...first, ...rest]) if (game && !result.some((other) => other.id === game.id)) result.push(game);
  return result.slice(0, CANDIDATES);
}
