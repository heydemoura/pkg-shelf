// How long to beat: matching package titles to HowLongToBeat games, the
// search client, and the background cache through the real HTTP server,
// against a stand-in for HowLongToBeat (tools/mock-hltb.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { HltbClient, HltbError, gameOf } from '../server/hltb/client.js';
import { baseName, cleanName, nameKey, pickGame, searchText, searchesFor } from '../server/hltb/match.js';
import { englishTitle, titlesOf } from '../server/hltb/index.js';
import { buildPkg } from '../tools/make-fixtures.mjs';
import { hltbGame, startMockHltb, SAMPLE_GAMES } from '../tools/mock-hltb.mjs';

const CHEAP_HASH = { N: 1024, r: 8, p: 1, keyLength: 32 };
const games = (...list) => list.map((entry) => gameOf(hltbGame(entry)));

test('package titles are cleaned, shortened and searched the way HowLongToBeat names games', () => {
  assert.equal(cleanName('ELDEN RING™'), 'ELDEN RING');
  assert.equal(cleanName('Hellblade: Senua’s Sacrifice™'), "Hellblade: Senua's Sacrifice");
  assert.equal(cleanName('KINGDOM HEARTS Ⅲ'), 'KINGDOM HEARTS III');
  assert.equal(cleanName('NINJA GAIDEN Σ2'), 'NINJA GAIDEN Sigma 2');
  assert.equal(cleanName('METAL GEAR SOLID Δ: SNAKE EATER'), 'METAL GEAR SOLID Delta: SNAKE EATER');

  assert.equal(baseName('Hollow Knight: Voidheart Edition'), 'Hollow Knight');
  assert.equal(baseName("DEATH STRANDING DIRECTOR'S CUT"), 'DEATH STRANDING');
  assert.equal(baseName("Yakuza 0 Director's Cut"), 'Yakuza 0');
  assert.equal(baseName('The Witcher 3: Wild Hunt – Complete Edition'), 'The Witcher 3: Wild Hunt');
  assert.equal(baseName('Crimson Desert Enhanced'), 'Crimson Desert');
  assert.equal(baseName("Marvel's Spider-Man"), "Marvel's Spider-Man");
  assert.equal(baseName('Horizon Zero Dawn™ Remastered'), 'Horizon Zero Dawn');
  assert.equal(baseName('METAL GEAR SOLID 4: Guns of the Patriots - Master Collection Version'), 'METAL GEAR SOLID 4: Guns of the Patriots');
  assert.equal(baseName('Divinity: Original Sin 2 - Definitive Edition'), 'Divinity: Original Sin 2');
  assert.equal(baseName('Little Nightmares Enhanced Edition'), 'Little Nightmares');
  assert.equal(baseName('Persona 5 Royal'), 'Persona 5 Royal');
  assert.equal(baseName('FINAL FANTASY VII REMAKE'), 'FINAL FANTASY VII REMAKE');

  assert.equal(nameKey("Marvel's Spider-Man: Miles Morales"), 'marvels spider man miles morales');
  assert.equal(nameKey('Divinity: Original Sin II'), nameKey('Divinity: Original Sin 2'));
  assert.equal(nameKey('Ratchet & Clank'), 'ratchet and clank');
  assert.equal(nameKey('Ghost of Yōtei'), 'ghost of yotei');

  // Every word has to appear in the game's name, so words only.
  assert.equal(searchText('NieR:Automata'), 'NieR Automata');
  assert.equal(searchText('Tony Hawk’s™ Pro Skater™ 1+2'), "Tony Hawk's Pro Skater 1 2");
  assert.equal(searchText("Marvel's Spider-Man"), "Marvel's Spider-Man");
  assert.equal(searchText('KINGDOM HEARTS - HD 1.5+2.5 ReMIX -'), 'KINGDOM HEARTS HD 1 5 2 5 ReMIX');
  assert.deepEqual(searchesFor('Hollow Knight: Voidheart Edition'), ['Hollow Knight Voidheart Edition', 'Hollow Knight']);
  assert.deepEqual(searchesFor('Stray'), ['Stray']);
});

test('the right game is picked from the search results', () => {
  // HowLongToBeat lists editions as aliases.
  const knight = games({ id: 1, name: 'Hollow Knight', alias: 'Hollow Knight: Voidheart Edition', main: 27 }, { id: 2, name: 'Hollow Knight: Silksong', main: 30 });
  assert.equal(pickGame('Hollow Knight: Voidheart Edition', knight).game.id, 1);
  assert.equal(pickGame('Hollow Knight: Voidheart Edition', knight).score, 1);
  // Without an alias, the name without its edition words still counts.
  assert.equal(pickGame('Mortal Shell: Enhanced Edition', games({ id: 3, name: 'Mortal Shell', main: 10 })).game.id, 3);
  // Roman numerals and marks.
  assert.equal(pickGame('Divinity: Original Sin 2 - Definitive Edition', games({ id: 4, name: 'Divinity: Original Sin II', main: 60 })).game.id, 4);
  assert.equal(pickGame('ARMORED CORE™ VI FIRES OF RUBICON™', games({ id: 5, name: 'Armored Core VI: Fires of Rubicon', main: 17 })).game.id, 5);
  // Sequels are other games.
  const nioh = games({ id: 6, name: 'Nioh 2', main: 47 }, { id: 7, name: 'Nioh', main: 36 });
  assert.equal(pickGame('Nioh', nioh).game.id, 7);
  assert.equal(pickGame('Nioh 2', nioh).game.id, 6);
  assert.equal(pickGame('Nioh 3', nioh), null);
  // Same name: the one released on the package's console, then the newer one.
  const gow = games({ id: 8, name: 'God of War', year: 2005, platforms: 'PlayStation 2, PlayStation 3', main: 9 }, { id: 9, name: 'God of War (2018)', year: 2018, platforms: 'PC, PlayStation 4', main: 20 });
  assert.equal(pickGame('God of War', gow, { platform: 'PS4' }).game.id, 9);
  const re4 = games({ id: 10, name: 'Resident Evil 4 (2005)', year: 2005, platforms: 'GameCube, PlayStation 2, PlayStation 4', main: 16 }, { id: 11, name: 'Resident Evil 4', year: 2023, platforms: 'PC, PlayStation 4, PlayStation 5', main: 16 });
  assert.equal(pickGame('Resident Evil 4', re4, { platform: 'PS5' }).game.id, 11);
  // DLC, mods and unrelated games are not picked.
  assert.equal(pickGame('Hollow Knight', games({ id: 12, name: 'Hollow Knight - Hidden Dreams', type: 'dlc', main: 1 })), null);
  assert.equal(pickGame('ProsperoEden', games({ id: 13, name: 'Prospero', main: 5 }, { id: 14, name: 'Garden of Eden', main: 3 })), null);
  assert.equal(pickGame('Anything', []), null);
});

test('titles are named by their base package, in English when the package has it', () => {
  const pkg = (fields) => ({ title_id: 'PPSA00001', pkg_type: 'base', platform: 'PS5', title_name: '', localized_titles: {}, ...fields });
  assert.equal(englishTitle(pkg({ title_name: 'ゴースト', localized_titles: { 'ja-JP': 'ゴースト', 'en-US': 'Ghost of Tsushima' } })), 'Ghost of Tsushima');
  assert.equal(englishTitle(pkg({ title_name: 'Stray', localized_titles: { 'fr-FR': 'Stray (FR)' } })), 'Stray');
  const titles = titlesOf([
    pkg({ title_id: 'cusa17225', pkg_type: 'dlc', title_name: '(Beach Time) Triple Pack', platform: 'PS4' }),
    pkg({ title_id: 'CUSA17225', pkg_type: 'update', title_name: 'Tales of Arise', platform: 'PS4' }),
    pkg({ title_id: 'PPSA00002', pkg_type: 'dlc', title_name: 'Only a DLC' }),
    pkg({ title_id: '', title_name: 'No ID' }),
    pkg({ title_id: 'PPSA00003', title_name: 'Unknown Package' }),
    pkg({ title_id: 'PPSA00004', title_name: 'Stray' }),
  ]);
  assert.deepEqual([...titles.values()].map(({ id, name, platform }) => [id, name, platform]), [['CUSA17225', 'Tales of Arise', 'PS4'], ['PPSA00004', 'Stray', 'PS5']]);
});

test('the client gets a token, searches, renews an expired token and reports "too many searches"', async (t) => {
  const mock = await startMockHltb();
  t.after(() => mock.close());
  const client = new HltbClient({ baseUrl: mock.url });
  const [ghost] = await client.search('Ghost of Tsushima');
  assert.deepEqual(ghost, {
    id: 51225, name: 'Ghost of Tsushima', alias: "Ghost of Tsushima: Director's Cut", type: 'game', year: 2020, platforms: 'PC, PlayStation 4, PlayStation 5',
    main: 90612, plus: 166680, full: 225036, all: 160776, counts: { main: 1873, plus: 937, full: 468, all: 3746 },
  });
  assert.equal(mock.inits, 1);
  await client.search('Elden Ring');
  assert.equal(mock.inits, 1, 'the token is reused');
  mock.expireToken();
  assert.equal((await client.search('Nioh')).length, 2, 'a new token, and the search again');
  assert.equal(mock.inits, 2);
  assert.deepEqual(mock.searches, ['ghost of tsushima', 'elden ring', 'nioh']);
  mock.rateLimited = true;
  await assert.rejects(client.search('Nioh'), (error) => error instanceof HltbError && error.rateLimited && error.retryAfter === 120);
  await assert.rejects(new HltbClient({ baseUrl: 'http://127.0.0.1:9' }).search('Nioh'), /not reachable/);
});

const SHELF = [
  ['ghost-ps5.pkg', 'PPSA03210', 'Ghost of Tsushima'],
  ['ghost-ps4.pkg', 'CUSA11456', 'Ghost of Tsushima'],
  ['knight.pkg', 'PPSA34971', 'Hollow Knight: Voidheart Edition'],
  ['elden.pkg', 'CUSA18723', 'ELDEN RING™'],
  ['gow.pkg', 'CUSA07408', 'God of War'],
  ['homebrew.pkg', 'PPSA99008', 'ProsperoEden'],
  ['codevein.pkg', 'PPSA23908', 'CODE VEIN II'],
];

// PKG Shelf with games on the shelf, asking the mock HowLongToBeat (or `client`).
async function start(t, { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-hltb-')), mock, client, shelf = SHELF, paceMs = 0 } = {}) {
  const library = path.join(dir, 'library');
  for (const [file, titleId, title] of shelf) {
    if (!fs.existsSync(path.join(library, file))) await buildPkg({ path: path.join(library, file), titleId, title, kind: 'base', size: 512 * 1024 });
  }
  fs.mkdirSync(library, { recursive: true });
  const app = await createApp(
    { host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data'), webDir: path.join(dir, 'web'), initialLibraryPaths: [library], version: 'test' },
    { auth: { hash: CHEAP_HASH }, hltb: { client: client || new HltbClient({ baseUrl: mock.url }), paceMs } },
  );
  await app.listen();
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, route, { body, cookie } = {}) => {
    const response = await fetch(base + route, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await response.json(); } catch {}
    return { status: response.status, body: json, cookie: (response.headers.get('set-cookie') || '').split(';')[0] };
  };
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
  };
  t.after(close);
  return { dir, base, call, app, close };
}

// The live events a stream gets while `during` runs, then for `ms` more.
async function events(base, cookie, ms, during) {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/events`, { headers: { Cookie: cookie }, signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  let text = '';
  const reading = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString('utf8');
      }
    } catch {}
  })();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await during();
  await new Promise((resolve) => setTimeout(resolve, ms));
  controller.abort();
  await reading;
  return [...text.matchAll(/^event: (\S+)\ndata: (.*)$/gm)].map((match) => ({ name: match[1], data: JSON.parse(match[2]) }));
}

// Until every title on the shelf has been looked up.
async function settled(call, { titles = 7, cookie } = {}) {
  for (let i = 0; i < 400; i++) {
    const { body } = await call('GET', '/api/hltb', { cookie });
    if (body.status.titles === titles && body.status.due === 0 && !body.status.busy) return body;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('the lookups did not finish');
}

test('every title on the shelf is looked up once, in the background, and kept across restarts', async (t) => {
  const mock = await startMockHltb();
  t.after(() => mock.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-hltb-'));
  const first = await start(t, { dir, mock });
  const snapshot = await settled(first.call);

  const { titles, status } = snapshot;
  assert.deepEqual(Object.keys(titles).sort(), ['CUSA07408', 'CUSA11456', 'CUSA18723', 'PPSA03210', 'PPSA23908', 'PPSA34971', 'PPSA99008']);
  const pick = (id) => [titles[id].state, titles[id].game?.id ?? null];
  assert.deepEqual(pick('PPSA03210'), ['found', 51225]);
  assert.deepEqual(pick('CUSA11456'), ['found', 51225]);
  assert.deepEqual(pick('PPSA34971'), ['found', 26286]);
  assert.deepEqual(pick('CUSA18723'), ['found', 68151]);
  assert.deepEqual(pick('CUSA07408'), ['found', 38050], 'the PS4 God of War is the 2018 one');
  assert.deepEqual(pick('PPSA99008'), ['none', null]);
  assert.deepEqual(pick('PPSA23908'), ['found', 169252], 'found, without times yet');
  assert.deepEqual(titles.PPSA03210.game, {
    id: 51225, name: 'Ghost of Tsushima', year: 2020, platforms: 'PC, PlayStation 4, PlayStation 5',
    main: 90612, plus: 166680, full: 225036, all: 160776, counts: { main: 1873, plus: 937, full: 468, all: 3746 },
    url: 'https://howlongtobeat.com/game/51225',
  });
  assert.ok(titles.PPSA03210.checkedAt > 0);
  assert.equal(titles.PPSA03210.candidates, undefined, 'the list stays light');
  assert.deepEqual(status, { enabled: true, titles: 7, checked: 7, found: 6, due: 0, busy: false, pausedUntil: 0, lastError: '' });

  // One search per title: the PS4 and PS5 Ghost of Tsushima share theirs, and
  // the Voidheart Edition is found under its own name (an alias).
  const searches = [...mock.searches];
  assert.equal(searches.filter((words) => words === 'ghost of tsushima').length, 1);
  assert.deepEqual(searches.filter((words) => words.startsWith('hollow knight')), ['hollow knight voidheart edition']);
  assert.equal(searches.length, 6);

  // Kept in hltb.json: a restart asks nothing again.
  await first.close();
  const kept = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'hltb.json'), 'utf8'));
  assert.equal(kept.titles.PPSA03210.game.id, 51225);
  assert.equal(kept.titles.PPSA03210.name, 'Ghost of Tsushima');
  const second = await start(t, { dir, mock });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const again = await settled(second.call);
  assert.equal(again.titles.CUSA07408.game.id, 38050);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(mock.searches.length, 6, 'nothing searched after the restart');
});

test('guests see how long games take; only admins look up again or pick the game', async (t) => {
  const mock = await startMockHltb();
  t.after(() => mock.close());
  const { call, dir, base } = await start(t, { mock });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const admin = (await call('PUT', '/api/auth/password', { body: { password: 'admin secret' } })).cookie;
  await call('PUT', '/api/auth/guest-password', { cookie: admin, body: { current: 'admin secret', password: 'guest secret' } });
  const guest = (await call('POST', '/api/auth/login', { body: { password: 'guest secret' } })).cookie;
  await settled(call, { cookie: admin, titles: 7 });

  // Reading is open to guests; the other games the search found are for admins.
  assert.equal((await call('GET', '/api/hltb', { cookie: guest })).body.titles.PPSA03210.game.id, 51225);
  const guestView = (await call('GET', '/api/hltb/PPSA03210', { cookie: guest })).body;
  assert.equal(guestView.game.id, 51225);
  assert.equal(guestView.candidates, undefined);
  const adminView = (await call('GET', '/api/hltb/ppsa34971', { cookie: admin })).body;
  assert.deepEqual(adminView.candidates.map((game) => game.id), [26286]);
  assert.equal((await call('GET', '/api/hltb/PPSA00000', { cookie: guest })).status, 404, 'not on the shelf');

  for (const [method, route, body] of [
    ['POST', '/api/hltb/PPSA03210/refresh', {}],
    ['POST', '/api/hltb/PPSA03210/search', { text: 'ghost' }],
    ['PUT', '/api/hltb/PPSA03210', { gameId: 'auto' }],
    ['PUT', '/api/settings', { hltbEnabled: false }],
  ]) {
    assert.equal((await call(method, route, { cookie: guest, body })).status, 403, `${method} ${route}`);
  }

  // Looking up again picks up HowLongToBeat's new times, and guests' pages follow live.
  mock.games[0] = hltbGame({ id: 51225, name: 'Ghost of Tsushima', year: 2020, main: 26, plus: 47, full: 63, players: 2000 });
  let refreshed;
  const live = await events(base, guest, 150, async () => {
    refreshed = await call('POST', '/api/hltb/PPSA03210/refresh', { cookie: admin, body: {} });
  });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.game.main, 26 * 3600);
  const update = live.findLast((event) => event.name === 'hltb' && event.data.titles.PPSA03210?.game);
  assert.equal(update.data.titles.PPSA03210.game.main, 26 * 3600);
  assert.equal(update.data.status.found, 6);

  // Picking another game by hand: search, choose, and lookups keep the choice.
  const found = await call('POST', '/api/hltb/CUSA07408/search', { cookie: admin, body: { text: 'god of war' } });
  assert.deepEqual(found.body.map((game) => game.id).sort((a, b) => a - b), [3978, 38050]);
  const chosen = await call('PUT', '/api/hltb/CUSA07408', { cookie: admin, body: { gameId: 3978 } });
  assert.deepEqual([chosen.body.game.id, chosen.body.pinned], [3978, true]);
  assert.equal((await call('POST', '/api/hltb/CUSA07408/refresh', { cookie: admin, body: {} })).body.game.id, 3978, 'a pinned game stays');
  assert.equal((await call('PUT', '/api/hltb/CUSA07408', { cookie: admin, body: { gameId: 12345 } })).status, 404, 'only games the search found');
  assert.equal((await call('PUT', '/api/hltb/CUSA07408', { cookie: admin, body: { gameId: 'x' } })).status, 400);
  const none = await call('PUT', '/api/hltb/CUSA07408', { cookie: admin, body: { gameId: null } });
  assert.deepEqual([none.body.state, none.body.game, none.body.pinned], ['none', null, true]);
  const auto = await call('PUT', '/api/hltb/CUSA07408', { cookie: admin, body: { gameId: 'auto' } });
  assert.deepEqual([auto.body.state, auto.body.game.id, auto.body.pinned], ['found', 38050, false]);
  assert.equal((await call('POST', '/api/hltb/PPSA00000/refresh', { cookie: admin, body: {} })).status, 404);
});

test('turned off in Settings, nothing is looked up; "too many searches" pauses the lookups', async (t) => {
  const mock = await startMockHltb();
  t.after(() => mock.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-hltb-'));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'settings.json'), JSON.stringify({ hltbEnabled: false }));
  const { call } = await start(t, { dir, mock });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (let i = 0; i < 200 && (await call('GET', '/api/hltb')).body.status.titles < 7; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const off = (await call('GET', '/api/hltb')).body;
  assert.equal(off.status.enabled, false);
  assert.equal(off.titles.PPSA03210.state, 'off');
  assert.equal(mock.searches.length, 0, 'nothing sent to HowLongToBeat');
  assert.equal((await call('POST', '/api/hltb/PPSA03210/refresh', { body: {} })).status, 409);
  assert.equal((await call('GET', '/api/settings')).body.hltbEnabled, false);
  assert.equal((await call('PUT', '/api/settings', { body: { hltbEnabled: 'yes' } })).status, 400);

  // On again, while HowLongToBeat says "too many searches": one try, then a pause.
  mock.rateLimited = true;
  assert.equal((await call('PUT', '/api/settings', { body: { hltbEnabled: true } })).body.hltbEnabled, true);
  let status;
  for (let i = 0; i < 200; i++) {
    status = (await call('GET', '/api/hltb')).body.status;
    if (status.pausedUntil) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(status.pausedUntil > Date.now() + 100_000, 'paused for at least what HowLongToBeat asked (120 s)');
  assert.match(status.lastError, /slow down/);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const view = (await call('GET', '/api/hltb/PPSA03210')).body;
  assert.equal(mock.inits, 1);
  const refused = await call('POST', '/api/hltb/PPSA03210/refresh', { body: {} });
  assert.equal(refused.status, 429);
  assert.match(refused.body.error, /slow down/);
  assert.ok(['pending', 'failed'].includes(view.state));
});

test('guests only read: their visits leave the lookups alone; an admin visit moves a title to the front', async (t) => {
  // A HowLongToBeat that answers only when the test says so.
  const asked = [];
  const client = { search: (text) => new Promise((resolve) => asked.push({ text, resolve })) };
  const shelf = ['Alpha Quest', 'Bravo Run', 'Charlie Drift', 'Echo Lines', 'Foxtrot Rally'].map((name, i) => [`game${i}.pkg`, `PPSA1000${i}`, name]);
  const { call, dir } = await start(t, { client, shelf });
  t.after(() => {
    for (const search of asked) search.resolve([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const admin = (await call('PUT', '/api/auth/password', { body: { password: 'admin secret' } })).cookie;
  await call('PUT', '/api/auth/guest-password', { cookie: admin, body: { current: 'admin secret', password: 'guest secret' } });
  const guest = (await call('POST', '/api/auth/login', { body: { password: 'guest secret' } })).cookie;
  const until = async (check) => {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(check());
  };

  // The lookups go in shelf order; the first one is waiting for its answer.
  await until(() => asked.length === 1);
  const nameOf = Object.fromEntries(shelf.map(([, id, name]) => [id, name]));
  const idOf = Object.fromEntries(shelf.map(([, id, name]) => [name, id]));
  const order = Object.keys((await call('GET', '/api/hltb', { cookie: admin })).body.titles).map((id) => nameOf[id]);
  assert.equal(asked[0].text, order[0]);

  // A guest opens the last title: it waits its turn.
  const guestView = await call('GET', `/api/hltb/${idOf[order[4]]}`, { cookie: guest });
  assert.deepEqual([guestView.status, guestView.body.state, guestView.body.candidates], [200, 'pending', undefined]);
  asked[0].resolve([]);
  await until(() => asked.length === 2);
  assert.equal(asked[1].text, order[1], 'the guest changed nothing');

  // An admin opens it: it goes next.
  assert.equal((await call('GET', `/api/hltb/${idOf[order[4]]}`, { cookie: admin })).status, 200);
  asked[1].resolve([]);
  await until(() => asked.length === 3);
  assert.equal(asked[2].text, order[4], 'the admin moved it up');
});
