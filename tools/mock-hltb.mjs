// A stand-in for HowLongToBeat's search API (see server/hltb/client.js), for
// tests and offline demos: hands out tokens, insists on the current one,
// finds games whose name or alias holds every search word, and can be told to
// answer "too many searches".
//
//   node tools/mock-hltb.mjs [--port 8899]
import http from 'node:http';
import { pathToFileURL } from 'node:url';

let gameSerial = 90000;

// A search result as HowLongToBeat sends it. Times in hours, for readability.
export function hltbGame({ id = ++gameSerial, name, alias = '', type = 'game', year = 2020, platforms = 'PlayStation 4, PlayStation 5', main = 0, plus = 0, full = 0, players = 100 }) {
  const seconds = (hours) => Math.round(hours * 3600);
  return {
    game_id: id,
    game_name: name,
    game_name_date: 0,
    game_alias: alias,
    game_type: type,
    game_image: `${id}_${name.replace(/\W+/g, '_')}.jpg`,
    comp_main: seconds(main),
    comp_plus: seconds(plus),
    comp_100: seconds(full),
    comp_all: seconds((main + plus + full) / 3),
    comp_main_count: main ? players : 0,
    comp_plus_count: plus ? Math.round(players / 2) : 0,
    comp_100_count: full ? Math.round(players / 4) : 0,
    comp_all_count: main ? players * 2 : 0,
    profile_platform: platforms,
    release_world: year,
    review_score: 80,
  };
}

export const SAMPLE_GAMES = [
  hltbGame({ id: 51225, name: 'Ghost of Tsushima', alias: "Ghost of Tsushima: Director's Cut", year: 2020, platforms: 'PC, PlayStation 4, PlayStation 5', main: 25.17, plus: 46.3, full: 62.51, players: 1873 }),
  hltbGame({ id: 26286, name: 'Hollow Knight', alias: 'Hollow Knight: Voidheart Edition', year: 2017, platforms: 'Nintendo Switch, PC, PlayStation 4, Xbox One', main: 27, plus: 41.6, full: 65.6, players: 4210 }),
  hltbGame({ id: 66080, name: 'Hollow Knight - Hidden Dreams', type: 'dlc', year: 2017, main: 1 }),
  hltbGame({ id: 68151, name: 'Elden Ring', year: 2022, platforms: 'PC, PlayStation 4, PlayStation 5, Xbox One, Xbox Series X/S', main: 59.5, plus: 99.4, full: 134.2, players: 6120 }),
  hltbGame({ id: 3978, name: 'God of War', year: 2005, platforms: 'PlayStation 2, PlayStation 3', main: 8.9, plus: 11.1, full: 16.4 }),
  hltbGame({ id: 38050, name: 'God of War (2018)', year: 2018, platforms: 'PC, PlayStation 4', main: 20.6, plus: 32.6, full: 51.4, players: 3100 }),
  hltbGame({ id: 36936, name: 'Nioh', year: 2017, platforms: 'PC, PlayStation 4, PlayStation 5', main: 36.1, plus: 69.7, full: 104.6 }),
  hltbGame({ id: 57702, name: 'Nioh 2', year: 2020, platforms: 'PC, PlayStation 4, PlayStation 5', main: 47.7, plus: 80.1, full: 116.7 }),
  hltbGame({ id: 169252, name: 'Code Vein II', year: 2026, platforms: 'PC, PlayStation 5, Xbox Series X/S' }),
];

export async function startMockHltb({ games = SAMPLE_GAMES, port = 0, host = '127.0.0.1' } = {}) {
  let tokens = 0;
  let token = '';
  const state = {
    games: [...games],
    searches: [], // the search words of every search answered
    inits: 0,
    rateLimited: false, // answer 429 to searches
    expireToken() { token = 'expired'; },
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/api/search/site/init') {
      state.inits++;
      token = `token-${++tokens}`;
      return send(200, { token });
    }
    if (req.method === 'POST' && url.pathname === '/api/search/site') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        if (req.headers['x-auth-token'] !== token) return send(403, { error: 'token' });
        if (state.rateLimited) return send(429, { error: 'Too many searches' }, { 'Retry-After': '120' });
        const body = JSON.parse(raw || '{}');
        const words = (body.searchTerms || []).map((word) => String(word).toLowerCase()).filter(Boolean);
        state.searches.push(words.join(' '));
        const data = state.games.filter((game) => {
          const text = `${game.game_name} ${game.game_alias}`.toLowerCase();
          return words.every((word) => text.includes(word));
        });
        send(200, { color: 'blue', title: '', category: 'games', count: data.length, pageCurrent: 1, pageTotal: 1, pageSize: 20, data, userData: [], displayModifier: null });
      });
      return undefined;
    }
    return send(404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  return Object.assign(state, {
    url: `http://${host}:${address.port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const index = process.argv.indexOf('--port');
  const mock = await startMockHltb({ port: index > 0 ? Number(process.argv[index + 1]) : 8899 });
  console.log(`Mock HowLongToBeat on ${mock.url}`);
}
