// PS4 consoles: only a PS4 is accepted, and packages are copied to it over FTP.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.js';
import { Ps4Copy, installedPaths, probePs4, sameSize } from '../server/ps4/goldhen.js';
import { buildPkg } from '../tools/make-fixtures.mjs';
import { startMockPs4 } from '../tools/mock-ps4.mjs';

const MiB = 1024 * 1024;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-ps4-'));
let app;
let url;
let ps4;
let library;
let ps4Id;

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
const settled = (id) => until(`install ${id}`, async () => (await jobs()).find((job) => job.id === id && ['completed', 'failed', 'canceled'].includes(job.state)), 30000);
const pkg = (kind, titleId = 'CUSA90002') => library.find((entry) => entry.pkg_type === kind && entry.title_id === titleId);
const item = async (entry, check) => until('eligibility', async () => {
  const found = (await api('GET', `/api/consoles/${ps4Id}/eligibility`)).body.items[entry.id];
  return found && check(found) && found;
});
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const refused = async (options, pattern) => {
  const mock = await startMockPs4(options);
  try {
    const answer = await probePs4(mock.host, mock.port);
    assert.equal(answer.online, false);
    assert.equal(answer.wrongConsole, true);
    assert.match(answer.error, pattern);
    const added = await api('POST', '/api/consoles', { type: 'ps4', host: mock.host, port: mock.port });
    assert.equal(added.status, 409);
    assert.match(added.body.error, pattern);
  } finally {
    await mock.close();
  }
};

before(async () => {
  const shelf = path.join(dir, 'shelf');
  const make = (name, options) => buildPkg({ path: path.join(shelf, name), fill: 'random', ...options });
  await make('Old Favourite.pkg', { titleId: 'CUSA90002', title: 'Old Favourite', kind: 'base', version: '01.00', size: 4 * MiB + 1 });
  await make('Old Favourite update.pkg', { titleId: 'CUSA90002', title: 'Old Favourite', kind: 'update', version: '01.03', size: 2 * MiB });
  await make('Old Favourite dlc.pkg', { titleId: 'CUSA90002', title: 'Old Favourite Extra', kind: 'dlc', size: MiB });
  await make('New.pkg', { titleId: 'PPSA90001', title: 'New Thing', kind: 'base', version: '01.000.000', size: 2 * MiB });
  ps4 = await startMockPs4();
  app = await createApp({ host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data'), webDir: path.join(dir, 'web'), initialLibraryPaths: [shelf], version: '0' });
  url = `http://127.0.0.1:${(await app.listen()).port}`;
  library = (await until('scan', async () => { const { body } = await api('GET', '/api/library'); return !body.scan.scanning && body.packages.length === 4 && body; })).packages;
});
after(async () => {
  await app?.close();
  await ps4?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a PS5, another FTP server and a silent address are refused', async () => {
  await refused({ model: 'ps5' }, /This is a PS5/);
  await refused({ model: 'ps5', selfCommand: true }, /This is a PS5/); // ftpsrv, which decrypts by default
  await refused({ model: 'other', greeting: '220 Welcome' }, /Only PS4 consoles/);
  const silent = await api('POST', '/api/consoles', { type: 'ps4', host: '127.0.0.1', port: 9 });
  assert.equal(silent.status, 409);
  assert.match(silent.body.error, /has to answer.*GoldHEN/);
  assert.equal((await api('GET', '/api/consoles')).body.length, 0);
});

test('a PS4 is recognised when its server decrypts, and its setting is left as it was', async () => {
  for (const options of [{ decrypt: true }, { selfCommand: true }]) {
    const mock = await startMockPs4(options);
    assert.deepEqual(await probePs4(mock.host, mock.port), { online: true });
    if (options.decrypt) assert.equal(mock.state.decrypt, true);
    await mock.close();
  }
});

test('a PS4 is added on port 2121 by default, and moved only to another PS4', async () => {
  let standard = null;
  try { standard = await startMockPs4({ host: '127.0.0.21', port: 2121 }); } catch {} // Linux only
  if (standard) {
    const entry = (await api('POST', '/api/consoles', { type: 'ps4', host: '127.0.0.21' })).body;
    assert.deepEqual([entry.port, entry.name, entry.url], [2121, 'PS4 (127.0.0.21)', 'ftp://127.0.0.21:2121']);
    await api('DELETE', `/api/consoles/${entry.id}`);
    await standard.close();
  }
  const added = (await api('POST', '/api/consoles', { type: 'ps4', host: ps4.host, port: ps4.port, name: 'PS4' })).body;
  ps4Id = added.id;
  assert.equal(added.type, 'ps4');
  await until('online', async () => (await api('GET', '/api/consoles')).body[0].status.online);
  const ps5 = await startMockPs4({ model: 'ps5' });
  assert.equal((await api('PUT', `/api/consoles/${ps4Id}`, { port: ps5.port })).status, 409);
  await ps5.close();
  assert.equal((await api('PUT', `/api/consoles/${ps4Id}`, { name: 'Den' })).body.port, ps4.port);
  assert.equal((await api('PUT', `/api/consoles/${ps4Id}`, { type: 'playstation' })).status, 400);
  assert.equal((await api('POST', `/api/consoles/${ps4Id}/trophies/sync`, {})).status, 409);
  assert.equal((await api('POST', `/api/consoles/${ps4Id}/uninstall`, { titleId: 'CUSA90002' })).status, 409);
});

test('only PS4 packages are taken', async () => {
  const result = (await api('POST', '/api/installs', { consoleId: ps4Id, packageIds: [pkg('base', 'PPSA90001').id] })).body;
  assert.equal(result.jobs.length, 0);
  assert.match(result.skipped[0].reason, /PS4 packages only/);
  assert.equal((await item(pkg('base', 'PPSA90001'), () => true)).other_platform, true);
});

test('packages are copied to /data/pkg byte for byte, the base first', async () => {
  const { jobs: created } = (await api('POST', '/api/installs', { consoleId: ps4Id, packageIds: [pkg('dlc').id, pkg('update').id, pkg('base').id] })).body;
  for (const job of created) {
    const done = await settled(job.id);
    assert.equal(done.state, 'completed', done.error);
    assert.equal(done.copy, true);
  }
  assert.ok(ps4.state.directories.has('/data/pkg'));
  for (const kind of ['base', 'update', 'dlc']) assert.equal(ps4.state.files.get(`/data/pkg/${pkg(kind).filename}`).sha256, sha(pkg(kind).path));
  assert.equal(ps4.state.files.size, 3, 'no partial files stay behind');
  assert.match(ps4.state.commands.find((line) => line.startsWith('STOR')), /Old Favourite\.pkg\.part$/);
  const base = await item(pkg('base'), (entry) => entry.copied_at);
  assert.equal(base.is_installed, false, 'copied is not installed');
});

test('a package already on the console is not sent twice', async () => {
  const uploads = () => ps4.state.commands.filter((line) => line.startsWith('STOR')).length;
  const before = uploads();
  const [job] = (await api('POST', '/api/installs', { consoleId: ps4Id, packageIds: [pkg('base').id] })).body.jobs;
  assert.equal((await settled(job.id)).state, 'completed');
  assert.equal(uploads(), before);
});

test('installed games are found on the console, and deleted copies forgotten', async () => {
  ps4.state.files.set('/user/app/CUSA90002/app.pkg', { size: pkg('base').file_size });
  ps4.state.directories.add('/mnt/ext0');
  ps4.state.files.set(`/mnt/ext0/user/addcont/CUSA90002/${pkg('dlc').content_id.slice(-16)}/ac.pkg`, { size: pkg('dlc').file_size });
  ps4.state.files.set('/user/patch/CUSA90002/patch.pkg', { size: 5 });
  ps4.state.files.delete(`/data/pkg/${pkg('base').filename}`);
  await api('POST', `/api/consoles/${ps4Id}/refresh`, {});
  const base = await item(pkg('base'), (entry) => entry.is_installed);
  assert.deepEqual([base.is_current, base.copied_at, base.installed_version], [true, 0, pkg('base').app_version]);
  assert.equal((await item(pkg('dlc'), () => true)).is_current, true);
  const update = await item(pkg('update'), () => true);
  assert.deepEqual([update.is_installed, update.is_current], [true, false], 'some other version of the update');
});

// ---- transfer failures -----------------------------------------------------------
async function send(mock, { cancelAt = 0, file_size } = {}) {
  const source = pkg('base');
  const copy = new Ps4Copy({
    console_: { host: mock.host, port: mock.port }, pkg: { ...source, file_size: file_size ?? source.file_size },
    onUpdate: (state) => { if (cancelAt && state.sentBytes >= cancelAt) copy.cancel(); },
  });
  return copy.run();
}

test('failures say why and leave nothing on the console', async () => {
  const mock = await startMockPs4({ directories: ['/data/pkg'] });
  try {
    mock.state.reject = 'Read-only file system';
    assert.deepEqual([(await send(mock)).error, mock.state.files.size], ['FTP: Read-only file system', 0]);
    mock.state.capacity = MiB;
    const full = await send(mock);
    assert.match(full.error, /did not keep the whole package.*full/);
    assert.equal(mock.state.files.size, 0);
    mock.state.capacity = Infinity;
    mock.state.breakAfter = MiB;
    assert.equal((await send(mock)).outcome, 'failed');
    assert.equal(mock.state.files.size, 0);
    mock.state.speed = 4 * MiB;
    assert.equal((await send(mock, { cancelAt: MiB })).outcome, 'canceled');
    assert.equal(mock.state.files.size, 0);
    mock.state.speed = 0;
    assert.match((await send(mock, { file_size: 1 })).error, /changed since/);
    // A different file under the same name is somebody else's.
    mock.state.files.set('/data/pkg/Old Favourite.pkg', { size: 12 });
    assert.equal((await send(mock)).file, '/data/pkg/Old Favourite (2).pkg');
    assert.equal(mock.state.files.get('/data/pkg/Old Favourite.pkg').size, 12);
    // The address went to a PS5 in the meantime.
    mock.state.model = 'ps5';
    const uploads = mock.state.commands.filter((line) => line.startsWith('STOR')).length;
    assert.match((await send(mock)).error, /This is a PS5/);
    assert.equal(mock.state.commands.filter((line) => line.startsWith('STOR')).length, uploads);
  } finally {
    await mock.close();
  }
});

test('packages over 4 GB: the console reports only the low 32 bits of a size', async () => {
  // As seen on a real PS4 with GoldHEN.
  assert.ok(sameSize(3686924288, 85291302912));
  assert.ok(sameSize(382009344, 26151813120));
  assert.ok(sameSize(3686924288 - 2 ** 32, 85291302912), 'or as a signed number');
  assert.ok(sameSize(85291302912, 85291302912));
  assert.ok(!sameSize(3686924287, 85291302912));
  assert.ok(!sameSize(null, 2 ** 32));
  assert.ok(!sameSize(5, 6));

  const big = { path: path.join(dir, 'big.pkg'), filename: 'big.pkg', file_size: 5 * 2 ** 30 + 7 };
  fs.closeSync(fs.openSync(big.path, 'w'));
  fs.truncateSync(big.path, big.file_size); // sparse
  const mock = await startMockPs4({ installed: { '/data/pkg/big.pkg': big.file_size }, directories: ['/data/pkg'] });
  const result = await new Ps4Copy({ console_: { host: mock.host, port: mock.port }, pkg: big }).run();
  assert.deepEqual([result.outcome, result.file], ['completed', '/data/pkg/big.pkg']);
  assert.ok(!mock.state.commands.some((line) => line.startsWith('STOR')), 'recognised as already copied');
  await mock.close();
});

test('installed paths come from well-formed IDs only', () => {
  assert.equal(installedPaths({ title_id: 'CUSA00001', pkg_type: 'base' })[0], '/user/app/CUSA00001/app.pkg');
  assert.deepEqual(installedPaths({ title_id: '../../x', pkg_type: 'base' }), []);
  assert.deepEqual(installedPaths({ title_id: 'CUSA00001', pkg_type: 'dlc', content_id: 'a/../b\r\nDELE x' }), []);
});
