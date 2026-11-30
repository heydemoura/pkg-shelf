// HowLongToBeat has no public API. This speaks to the one its own search page
// uses (2026): GET /api/search/site/init hands out a short-lived token, then
// POST /api/search/site with the token in x-auth-token returns the games.
// A 403 means the token expired (get a new one and retry once); a 429 means
// too many searches. The API only answers requests that carry its search
// page's Referer and Origin; PKG Shelf names itself in the User-Agent.
//
// Times come back in seconds: comp_main (Main Story), comp_plus (Main + Extras),
// comp_100 (Completionist), comp_all (All Styles); 0 when nobody submitted one.

export const HLTB_URL = 'https://howlongtobeat.com';
const TIMEOUT_MS = 20_000;

export class HltbError extends Error {
  constructor(message, { status = 0, retryAfter = 0 } = {}) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter; // seconds, for 429
  }

  get rateLimited() {
    return this.status === 429;
  }
}

const seconds = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.round(Number(value)) : 0);
const count = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.round(Number(value)) : 0);

// The fields PKG Shelf keeps from a search result.
export function gameOf(raw) {
  return {
    id: Number(raw.game_id) || 0,
    name: String(raw.game_name || ''),
    alias: String(raw.game_alias || ''),
    type: String(raw.game_type || ''),
    year: Number(raw.release_world) || 0,
    platforms: String(raw.profile_platform || ''),
    main: seconds(raw.comp_main),
    plus: seconds(raw.comp_plus),
    full: seconds(raw.comp_100),
    all: seconds(raw.comp_all),
    counts: { main: count(raw.comp_main_count), plus: count(raw.comp_plus_count), full: count(raw.comp_100_count), all: count(raw.comp_all_count) },
  };
}

function searchBody(terms) {
  const any = { mode: 'include', values: [] };
  return {
    searchType: 'games',
    searchTerms: terms,
    searchPage: 1,
    size: 20,
    searchOptions: {
      games: {
        userId: 0,
        platform: any,
        sortCategory: 'popular',
        rangeCategory: 'main',
        rangeTime: { min: null, max: null },
        gameplay: { perspective: any, flow: any, genre: any },
        year: any,
        modifier: '',
      },
      users: { sortCategory: 'postcount' },
      lists: { sortCategory: 'follows' },
      filter: '',
      sort: 0,
      randomizer: 0,
    },
    useCache: true,
  };
}

export class HltbClient {
  #base;
  #fetch;
  #userAgent;
  #token = null;

  constructor({ baseUrl = HLTB_URL, fetch = globalThis.fetch, userAgent = 'PKG-Shelf' } = {}) {
    this.#base = baseUrl.replace(/\/+$/, '');
    this.#fetch = fetch;
    this.#userAgent = userAgent;
  }

  get baseUrl() {
    return this.#base;
  }

  // Games matching every word of `text`, most popular first.
  async search(text) {
    const terms = String(text).trim().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    for (let attempt = 0; ; attempt++) {
      const token = this.#token || await this.#init();
      const response = await this.#request('/api/search/site', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-auth-token': token },
        body: JSON.stringify(searchBody(terms)),
      });
      if (response.status === 403 && attempt === 0) {
        this.#token = null;
        continue;
      }
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('retry-after')) || 60;
        throw new HltbError('HowLongToBeat asked to slow down', { status: 429, retryAfter });
      }
      if (!response.ok) throw new HltbError(`HowLongToBeat search failed (${response.status})`, { status: response.status });
      const payload = await response.json().catch(() => null);
      if (!payload || !Array.isArray(payload.data)) throw new HltbError('HowLongToBeat sent an answer PKG Shelf does not understand', { status: response.status });
      return payload.data.map(gameOf).filter((game) => game.id && game.name);
    }
  }

  async #init() {
    const response = await this.#request(`/api/search/site/init?t=${Date.now()}`);
    if (response.status === 429) throw new HltbError('HowLongToBeat asked to slow down', { status: 429, retryAfter: Number(response.headers.get('retry-after')) || 60 });
    const payload = response.ok ? await response.json().catch(() => null) : null;
    if (!payload?.token) throw new HltbError(`HowLongToBeat did not hand out a search token (${response.status})`, { status: response.status });
    this.#token = String(payload.token);
    return this.#token;
  }

  async #request(route, options = {}) {
    try {
      return await this.#fetch(this.#base + route, {
        ...options,
        headers: { 'User-Agent': this.#userAgent, Accept: 'application/json', Referer: `${this.#base}/`, Origin: this.#base, ...options.headers },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new HltbError(`HowLongToBeat is not reachable (${error.cause?.code || error.name || error.message})`);
    }
  }
}

export const gameUrl = (id, base = HLTB_URL) => `${base}/game/${id}`;
