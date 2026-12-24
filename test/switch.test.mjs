// Nintendo Switch support: reading packages, and installing them through DBI's FTP server.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.js';
import { pickGame, baseName } from '../server/hltb/match.js';
import { KeyStore, SwitchKeys, parseKeyFile } from '../server/switch/keys.js';
import { DbiInstall, DbiSessions, uploadName } from '../server/switch/dbi.js';
import { kindOfId, parseFileName, parseNacp, parseSwitchPackage, systemVersion } from '../server/switch/parser.js';
import { FIXTURE_KEYS, buildSwitchPackage, nacp } from '../tools/lib/switch-package.mjs';
import { startMockDbi } from '../tools/mock-dbi.mjs';

const GAME = '0100AB1234560000';
const UPDATE = '0100AB1234560800';
const DLC = '0100AB1234561001';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(3000)]);
const keys = new SwitchKeys(parseKeyFile(FIXTURE_KEYS));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-switch-'));
const at = (name) => path.join(dir, name);
const base = { applicationId: GAME, titles: { 'en-US': 'Paper  Comet', 'ja-JP': '紙の彗星' }, publisher: 'Tiny Orbit', displayVersion: '1.0.2', requiredSystem: '15.0.1', icon: JPEG, size: 3_000_000 };
const update = { ...base, kind: 'update', id: UPDATE, version: 131072, displayVersion: '1.2.0', size: 500_000 };
const dlc = { kind: 'dlc', applicationId: GAME, id: DLC, version: 65536, size: 1000 };

// ---- packages ------------------------------------------------------------------
test('NSP: title, version, publisher, languages, system and icon come from the package', async () => {
  const { file } = await buildSwitchPackage(at('whatever.nsp'), base);
  const info = await parseSwitchPackage(file, keys);
  assert.equal(info.title_id, GAME);
  assert.equal(info.title_name, 'Paper Comet');
  assert.deepEqual(info.localized_titles, { 'en-US': 'Paper Comet', 'ja-JP': '紙の彗星' });
  assert.equal(info.publisher, 'Tiny Orbit');
  assert.equal(info.app_version, '1.0.2');
  assert.equal(info.pkg_type, 'base');
  assert.equal(info.required_system, '15.0.1');
  assert.equal(info.format, 'NSP');
  assert.equal(info.sdk_target, '15.3.0');
  assert.equal(info.limited, '');
  assert.ok(info.install_size > 3_000_000);
  assert.ok(info.icon.equals(JPEG));
});

test('eShop encryption: the title key is taken from the ticket, or from title.keys', async () => {
  const { file } = await buildSwitchPackage(at('eshop.nsz'), { ...update, eshop: true, generation: 1 });
  const info = await parseSwitchPackage(file, keys);
  assert.deepEqual([info.title_id, info.content_id, info.pkg_type, info.app_version, info.content_version, info.format], [GAME, UPDATE, 'update', '1.2.0', 131072, 'NSZ']);
  assert.equal(info.title_name, 'Paper Comet');
});

test('XCI: the game partition is read, with and without the key area in front', async () => {
  const { file } = await buildSwitchPackage(at('cart.xci'), [base, update, dlc]);
  const shifted = at('full-dump.xci');
  fs.writeFileSync(shifted, Buffer.concat([Buffer.alloc(0x1000), fs.readFileSync(file)]));
  for (const name of [file, shifted]) {
    const info = await parseSwitchPackage(name, keys);
    assert.equal(info.title_id, GAME);
    assert.equal(info.pkg_type, 'base');
    assert.equal(info.format, 'XCI');
    assert.equal(info.app_version, '1.2.0', 'a bundle is described by the update inside');
    assert.deepEqual(info.bundled.map((item) => [item.pkg_type, item.content_id]), [['update', UPDATE], ['dlc', DLC]]);
  }
});

test('DLC belongs to its game and is named by the file', async () => {
  const { file } = await buildSwitchPackage(at(`Paper Comet [DLC Moon Pack][${DLC}][v65536].nsp`), dlc);
  const info = await parseSwitchPackage(file, keys);
  assert.deepEqual([info.title_id, info.content_id, info.pkg_type, info.title_name, info.icon], [GAME, DLC, 'dlc', 'Moon Pack', null]);
});

test('without keys, or with keys that are too old, the file name is used and says so', async () => {
  const { file } = await buildSwitchPackage(at(`Paper Comet [${UPDATE}][v131072] (0.5 GB).nsp`), { ...update, generation: 1 });
  const none = await parseSwitchPackage(file, new SwitchKeys());
  assert.deepEqual([none.title_id, none.content_id, none.pkg_type, none.title_name, none.app_version], [GAME, UPDATE, 'update', 'Paper Comet', '131072']);
  assert.match(none.limited, /No Switch keys/);
  const old = new SwitchKeys(parseKeyFile(FIXTURE_KEYS.replace(/^master_key_01.*$/m, '')));
  assert.match((await parseSwitchPackage(file, old)).limited, /newer Switch keys/);
  const wrong = new SwitchKeys(parseKeyFile(`header_key = ${'ab'.repeat(16)}${'cd'.repeat(16)}`));
  assert.match((await parseSwitchPackage(file, wrong)).limited, /do not open/);
});

test('incomplete, foreign and Switch 2 files are refused', async () => {
  const { file } = await buildSwitchPackage(at('whole.nsp'), base);
  const cut = at('cut.nsp');
  fs.writeFileSync(cut, fs.readFileSync(file).subarray(0, 900_000));
  await assert.rejects(parseSwitchPackage(cut, keys), /incomplete/);
  for (const [name, bytes] of [['junk.nsp', crypto.randomBytes(5000)], ['empty.xci', Buffer.alloc(0)], ['bad.nsp', Buffer.concat([Buffer.from('PFS0'), Buffer.alloc(12, 0xff)])]]) {
    fs.writeFileSync(at(name), bytes);
    await assert.rejects(parseSwitchPackage(at(name), keys), { name: 'SwitchParseError' });
  }
  await buildSwitchPackage(at('two.nsp'), { ...base, applicationId: '0400AB1234560000' });
  await assert.rejects(parseSwitchPackage(at('two.nsp'), keys), /Switch 2/);
});

test('file names and title IDs', () => {
  assert.deepEqual(parseFileName('Sky_Kart [Extra Cup DLC][0100AB1234561002][v0].nsp'), { id: '0100AB1234561002', version: 0, dlc: 'Extra Cup', name: 'Sky Kart' });
  assert.equal(parseFileName('Sky Kart [DLC Extra Cup [0100AB1234561002][v0].nsp').dlc, 'Extra Cup');
  assert.equal(parseFileName('Sky Kart [0100AB1234560000][v0] (6.71 GB).xci').name, 'Sky Kart');
  assert.equal(parseFileName('OCTO.nsp').id, '');
  assert.deepEqual(kindOfId(UPDATE), { kind: 'update', applicationId: GAME });
  assert.deepEqual(kindOfId(DLC), { kind: 'dlc', applicationId: GAME });
  assert.deepEqual(kindOfId(GAME), { kind: 'base', applicationId: GAME });
  assert.equal(systemVersion(0x3c100000), '15.1.0');
});

test('compressed names (system 21) are read', () => {
  const plain = nacp({ titles: { 'en-US': 'Paper Comet' }, publisher: 'Tiny Orbit', displayVersion: '2.0.0' });
  const packed = zlib.deflateRawSync(plain.subarray(0, 0x3000));
  const data = Buffer.from(plain);
  data.fill(0, 0, 0x3000);
  data.writeUInt16LE(packed.length, 0);
  packed.copy(data, 2);
  data[0x3215] = 1;
  assert.deepEqual(parseNacp(data), { titles: { 'en-US': 'Paper Comet' }, publisher: 'Tiny Orbit', displayVersion: '2.0.0' });
});

test('the key file is found, checked and re-read when it changes', () => {
  const file = at('prod.keys');
  const store = new KeyStore({ dataDir: dir, configured: () => file });
  assert.deepEqual([store.status().found, store.status().error], [false, 'File not found']);
  fs.writeFileSync(file, 'master_key_00 = 00112233445566778899aabbccddeeff\n');
  assert.match(store.status().error, /header_key/);
  fs.writeFileSync(file, FIXTURE_KEYS);
  assert.deepEqual(store.status(), { found: true, path: file, error: '', generation: 1 });
  assert.ok(store.load().usable);
});

test('HowLongToBeat: the Switch game wins among games of the same name', () => {
  const games = [
    { id: 1, name: 'Paper Comet', platforms: 'PlayStation 4, PC', main: 5, year: 2022 },
    { id: 2, name: 'Paper Comet', platforms: 'Nintendo Switch', main: 6, year: 2020 },
  ];
  assert.equal(pickGame('Paper Comet', games, { platform: 'Switch' }).game.id, 2);
  assert.equal(baseName('Paper Comet for Nintendo Switch'), 'Paper Comet');
  assert.equal(baseName('Paper Comet Nintendo Switch Edition'), 'Paper Comet');
});

test('upload names are safe for FTP and the SD card, and keep the extension', () => {
  assert.equal(uploadName('Pokémon Let’s Go: A?B [0100][v0].NSP'), "Pokemon Let's Go A B [0100][v0].nsp");
  assert.equal(uploadName('紙の彗星.xci'), 'package.xci');
  assert.ok(uploadName(`${'x'.repeat(400)}.nsz`).length < 180);
  assert.doesNotMatch(uploadName('a\r\nDELE b.nsp'), /[\r\n]/);
});

// ---- the whole application against a mock DBI -----------------------------------
let app;
let url;
let dbi;
let library;
let switchId;
const api = async (method, route, body) => {
  const response = await fetch(url + route, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json().catch(() => null) };
};
const until = async (label, check, timeoutMs = 15000) => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 40))) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`Timed out: ${label}`);
};
const jobs = async () => (await api('GET', '/api/installs')).body.jobs;
const pkg = (kind) => library.find((entry) => entry.pkg_type === kind && entry.platform === 'Switch');
const settled = (id) => until(`install ${id}`, async () => (await jobs()).find((job) => job.id === id && ['completed', 'failed', 'canceled'].includes(job.state)), 30000);

before(async () => {
  const shelf = at('shelf');
  await buildSwitchPackage(path.join(shelf, `Paper Comet [${GAME}][v0].nsp`), base);
  await buildSwitchPackage(path.join(shelf, `Paper Comet [${UPDATE}][v131072].nsz`), update);
  await buildSwitchPackage(path.join(shelf, `Paper Comet [DLC Moon Pack][${DLC}][v65536].nsp`), dlc);
  fs.writeFileSync(path.join(shelf, 'exefs.nsp'), 'a mod');
  fs.writeFileSync(path.join(shelf, 'broken.nsp'), 'nothing');
  dbi = await startMockDbi();
  app = await createApp({ host: '127.0.0.1', port: 0, dataDir: at('data'), webDir: at('web'), initialLibraryPaths: [shelf], version: '0', switchKeys: at('app.keys') });
  url = `http://127.0.0.1:${(await app.listen()).port}`;
  const scan = async () => (await api('GET', '/api/library')).body;
  // Keys arrive after the first scan: what was read by name is then read again.
  const first = await until('first scan', async () => { const data = await scan(); return !data.scan.scanning && data.packages.length === 3 && data; });
  assert.ok(first.packages.every((entry) => entry.limited && !entry.icon));
  assert.deepEqual(first.problems.map((entry) => path.basename(entry.path)), ['broken.nsp']);
  fs.writeFileSync(at('app.keys'), FIXTURE_KEYS);
  await api('POST', '/api/library/scan', {});
  library = (await until('second scan', async () => { const data = await scan(); return !data.scan.scanning && data.packages.every((entry) => !entry.limited) && data; })).packages;
});
after(async () => {
  await app?.close();
  await dbi?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the catalogue shows Switch packages with their icon, and keys never leave the server', async () => {
  assert.ok(library.every((entry) => entry.platform === 'Switch' && entry.title_id === GAME));
  const icon = await fetch(`${url}/api/icons/${pkg('base').icon}.png`);
  assert.equal(icon.headers.get('content-type'), 'image/jpeg');
  assert.ok(Buffer.from(await icon.arrayBuffer()).equals(JPEG));
  const settings = (await api('GET', '/api/settings')).body;
  assert.equal(settings.switchKeys.found, true);
  assert.doesNotMatch(JSON.stringify(settings), /[0-9a-f]{32}/i);
});

test('a Switch is registered on any port, 5000 by default, and checked by its greeting', async () => {
  for (const [port, saved] of [[undefined, 5000], [5000, 5000], [6000, 6000]]) {
    const entry = await api('POST', '/api/consoles', { type: 'switch', host: '127.0.0.9', port });
    assert.equal(entry.body.port, saved, entry.body.error);
    assert.equal((await api('DELETE', `/api/consoles/${entry.body.id}`)).body.error, undefined);
  }
  const probe = (await api('POST', '/api/consoles/probe', { type: 'switch', host: '127.0.0.1', port: dbi.port })).body;
  assert.equal(probe.online, true);
  const added = (await api('POST', '/api/consoles', { type: 'switch', host: '127.0.0.1', port: dbi.port, name: 'Switch' })).body;
  switchId = added.id;
  assert.equal(added.type, 'switch');
  await until('online', async () => (await api('GET', '/api/consoles')).body[0].status.online);
  assert.equal((await api('POST', `/api/consoles/${switchId}/trophies/sync`, {})).status, 409);
  assert.equal((await api('POST', `/api/consoles/${switchId}/uninstall`, { titleId: GAME })).status, 409);
  assert.equal(dbi.state.commands.length, 0, 'a status check sends no command');
});

test('a game, its update and its DLC install in order over one DBI session, byte for byte', async () => {
  const { jobs: created } = (await api('POST', '/api/installs', { consoleId: switchId, packageIds: [pkg('dlc').id, pkg('update').id, pkg('base').id] })).body;
  for (const job of created) assert.equal((await settled(job.id)).state, 'completed');
  assert.deepEqual(dbi.state.installs.map((entry) => entry.name), [pkg('base').filename, pkg('dlc').filename, pkg('update').filename]);
  for (const entry of dbi.state.installs) {
    const source = library.find((item) => item.filename === entry.name);
    assert.equal(entry.sha256, crypto.createHash('sha256').update(fs.readFileSync(source.path)).digest('hex'));
  }
  assert.equal(dbi.state.sessions, 1);
  assert.ok(!dbi.state.commands.includes('QUIT'));
  const { items } = (await api('GET', `/api/consoles/${switchId}/eligibility`)).body;
  assert.ok(library.every((entry) => items[entry.id].is_installed && items[entry.id].is_current && items[entry.id].can_install));
  const forgotten = (await api('POST', `/api/consoles/${switchId}/forget`, { titleId: GAME })).body;
  assert.ok(library.every((entry) => !forgotten.items[entry.id].is_installed));
});

test('an install waits for DBI to be opened, and can be canceled while it waits', async () => {
  await until('DBI to leave FTP mode', () => !dbi.state.listening);
  const [job] = (await api('POST', '/api/installs', { consoleId: switchId, packageIds: [pkg('dlc').id] })).body.jobs;
  const waiting = await until('waiting', async () => (await jobs()).find((entry) => entry.id === job.id && entry.state === 'waiting'));
  assert.match(waiting.prompt, /Run FTP server/);
  await api('POST', `/api/installs/${job.id}/cancel`, {});
  assert.equal((await settled(job.id)).state, 'canceled');
  const [second] = (await api('POST', '/api/installs', { consoleId: switchId, packageIds: [pkg('dlc').id] })).body.jobs;
  await until('waiting again', async () => (await jobs()).find((entry) => entry.id === second.id && entry.state === 'waiting'));
  await dbi.open();
  assert.equal((await settled(second.id)).state, 'completed');
});

test('a PlayStation gets no Switch packages', async () => {
  const added = (await api('POST', '/api/consoles', { host: '127.0.0.1', port: 9, name: 'PS5' })).body;
  assert.equal(added.type, 'playstation');
  const result = (await api('POST', '/api/installs', { consoleId: added.id, packageIds: [pkg('base').id] })).body;
  assert.equal(result.jobs.length, 0);
  assert.match(result.skipped[0].reason, /Nintendo Switch/);
  const { items } = (await api('GET', `/api/consoles/${added.id}/eligibility`)).body;
  assert.equal(items[pkg('base').id].other_platform, true);
  assert.equal((await api('PUT', `/api/consoles/${added.id}`, { type: 'switch' })).status, 400);
});

// ---- transfer failures -----------------------------------------------------------
async function send(mock, { cancelAt = 0, ...options } = {}) {
  const sessions = new DbiSessions();
  const file = pkg('base');
  const seen = [];
  const install = new DbiInstall({
    sessions, console_: { id: 'x', host: mock.host, port: mock.port }, pkg: { ...file, ...options.pkg }, waitMs: 300, retryMs: 50,
    onUpdate: (state) => {
      seen.push(state);
      if (cancelAt && state.sentBytes >= cancelAt) install.cancel();
    },
  });
  const result = await install.run();
  sessions.closeAll();
  return { ...result, seen };
}

test('failures are reported with the console\'s reason', async () => {
  const mock = await startMockDbi({ sticky: true });
  try {
    mock.state.reject = 'Not enough space';
    const refused = await send(mock);
    assert.deepEqual([refused.outcome, refused.error], ['failed', 'FTP: Not enough space']);
    mock.state.breakAfter = 500_000;
    const broken = await send(mock);
    assert.equal(broken.outcome, 'failed');
    assert.match(broken.error, /aborted: not enough space/);
    assert.match((await send(mock, { pkg: { file_size: 1 } })).error, /changed since/);
    const fine = await send(mock);
    assert.equal(fine.outcome, 'completed');
    assert.equal(fine.seen.at(-1).prompt, 'Finishing installation');
    const before = mock.state.installs.length;
    mock.state.speed = 2_000_000;
    assert.equal((await send(mock, { cancelAt: 100_000 })).outcome, 'canceled');
    assert.equal(mock.state.installs[before].done, false);
  } finally {
    await mock.close();
  }
  const gone = await send(mock);
  assert.equal(gone.outcome, 'failed');
  assert.match(gone.error, /Run FTP server/);
});
