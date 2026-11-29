// Trophy collection: file formats, the FTP client and a full sync against an
// in-process FTP server that behaves like the console's ftpsrv.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { describeSet, pickLanguage, readProgress, readUcpTable, setIdFromNpbind, userName } from '../server/trophies/formats.js';
import { FtpClient } from '../server/trophies/ftp.js';
import { TrophyCollector } from '../server/trophies/collector.js';
import { decodePng, encodePng } from '../server/trophies/png.js';

const YEAR_ONE_US = 62135596800000000n;
const PNG = (seed) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, seed)]);

// TRPTITLE.DAT as described in docs/trophies.md.
function buildProgress(setId, trophies) {
  const records = [];
  const toc = [];
  let offset = 0x30 + 2 * 0x20;
  const add = (type, bodySize, bodies) => {
    toc.push({ type, bodySize, count: bodies.length, offset });
    for (const body of bodies) {
      const record = Buffer.alloc(0x10 + bodySize);
      record.writeUInt32BE(type, 0);
      record.writeUInt32BE(bodySize, 4);
      body.copy(record, 0x10);
      records.push(record);
      offset += record.length;
    }
  };
  const head = Buffer.alloc(0x480);
  head.write(setId, 0, 'latin1');
  add(0x300, 0x480, [head]);
  add(0x800, 0x50, trophies.map(({ id, earnedAt }) => {
    const body = Buffer.alloc(0x50);
    body.writeUInt32BE(id, 0);
    if (earnedAt) {
      body.writeUInt32BE(1, 4);
      body.writeBigUInt64BE(BigInt(earnedAt) * 1000n + YEAR_ONE_US, 0x10);
    }
    return body;
  }));
  const contents = Buffer.alloc(0x30 + toc.length * 0x20);
  contents.write('T2TD', 0, 'latin1');
  contents.writeUInt32BE(toc.length, 0x08);
  toc.forEach((entry, index) => {
    const at = 0x30 + index * 0x20;
    contents.writeUInt32BE(entry.type, at);
    contents.writeUInt32BE(entry.bodySize, at + 0x04);
    contents.writeUInt32BE(entry.count, at + 0x0c);
    contents.writeBigUInt64BE(BigInt(entry.offset), at + 0x10);
  });
  const stream = Buffer.concat([contents, ...records]);
  const blocks = Math.ceil(stream.length / 0x400);
  const file = Buffer.alloc(0x40 + blocks * 0x420);
  file.write('T2PD', 0, 'latin1');
  file.writeBigUInt64BE(0x420n, 0x08);
  file.writeBigUInt64BE(BigInt(blocks), 0x20);
  for (let i = 0; i < blocks; i++) {
    const start = 0x40 + i * 0x420;
    stream.copy(file, start, i * 0x400, Math.min(stream.length, (i + 1) * 0x400));
    crypto.createHash('sha256').update(file.subarray(start, start + 0x400)).digest().copy(file, start + 0x400);
  }
  return file;
}

// TROPHY.UCP: a plain archive.
function buildUcp(files) {
  const entries = Object.entries(files);
  const tableEnd = 0x60 + entries.length * 0x40;
  const head = Buffer.alloc(tableEnd);
  head.writeUInt32BE(0xb228c60a, 0);
  head.writeUInt32BE(1, 4);
  head.writeUInt32BE(entries.length, 0x10);
  head.writeUInt32BE(0x40, 0x14);
  let offset = tableEnd;
  entries.forEach(([name, data], index) => {
    const at = 0x60 + index * 0x40;
    head.write(name, at, 'utf8');
    head.writeBigUInt64BE(BigInt(offset), at + 0x20);
    head.writeBigUInt64BE(BigInt(data.length), at + 0x28);
    offset += data.length;
  });
  head.writeBigUInt64BE(BigInt(offset), 0x08);
  return Buffer.concat([head, ...entries.map(([, data]) => data)]);
}

function trophySet(setId, name, trophies, pictures = {}) {
  const conf = { trophyNpCommId: setId, trophyDefinitionRevision: 3, platform: ['PS5'], defaultLanguage: 'ja-JP', trophies: trophies.map((t) => ({ id: String(t.id).padStart(4, '0'), grade: t.grade, hidden: Boolean(t.hidden) })) };
  const meta = (title) => ({ metadata: { titleMetadata: { name: title }, trophyMetadata: trophies.map((t) => ({ id: String(t.id).padStart(4, '0'), name: `${title} ${t.id}`, detail: `Do thing ${t.id}` })) } });
  const files = {
    'icon0_ja-JP.png': PNG(9),
    'icon0_en-US.png': PNG(1),
    'tropconf.json': Buffer.from(JSON.stringify(conf)),
    'tropmeta_ja-JP.json': Buffer.from(JSON.stringify(meta(`${name} JP`))),
    'tropmeta_en-US.json': Buffer.from(JSON.stringify(meta(name))),
  };
  for (const t of trophies) files[`trop${String(t.id).padStart(4, '0')}.png`] = PNG(10 + t.id);
  return buildUcp({ ...files, ...pictures });
}

// A small FTP server with ftpsrv's quirks: MLSD ignores its argument, REST + RETR
// serve byte ranges, and a transfer the client stops early answers 550.
async function startFtpServer(tree) {
  const reads = [];
  const times = {};
  const stats = { connections: 0 };
  const server = net.createServer((control) => {
    stats.connections++;
    let cwd = '/';
    let rest = 0;
    let passive = null;
    control.setEncoding('utf8');
    control.write('220 test ftpsrv\r\n');
    const reply = (line) => control.write(`${line}\r\n`);
    const resolve = (target) => path.posix.resolve(cwd, target || '.');
    const children = (dir) => {
      const prefix = dir === '/' ? '/' : `${dir}/`;
      const names = new Map();
      for (const key of Object.keys(tree)) {
        if (!key.startsWith(prefix)) continue;
        const [name, ...more] = key.slice(prefix.length).split('/');
        names.set(name, more.length ? 'dir' : 'file');
      }
      return names;
    };
    const withData = (send) => {
      const pending = passive;
      passive = null;
      pending.then((socket) => {
        reply('150 Opening data connection');
        send(socket);
      });
    };
    let buffer = '';
    control.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const [command, ...args] = line.split(' ');
        const arg = args.join(' ');
        switch (command.toUpperCase()) {
          case 'USER': reply('331 any password'); break;
          case 'PASS': reply('230 ok'); break;
          case 'TYPE': reply('200 ok'); break;
          case 'QUIT': reply('221 bye'); control.end(); break;
          case 'CWD': {
            const target = resolve(arg);
            if (target === '/' || children(target).size) { cwd = target; reply('250 ok'); } else reply('550 No such file or directory');
            break;
          }
          case 'REST': rest = Number(arg); reply(`350 restarting at ${rest}`); break;
          case 'PASV': {
            passive = new Promise((accept) => {
              const data = net.createServer((socket) => { data.close(); accept(socket); });
              data.listen(0, '127.0.0.1', () => {
                const { port } = data.address();
                reply(`227 Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})`);
              });
            });
            break;
          }
          case 'MLSD': {
            const lines = [...children(cwd)].map(([name, type]) => {
              const full = path.posix.join(cwd, name);
              const size = type === 'file' ? tree[full].length : 4096;
              return `type=${type};size=${size};modify=${times[full] || '20261128120000'}; ${name}\r\n`;
            });
            withData((socket) => socket.end(['type=dir;size=1;modify=20000101000000; .\r\n', ...lines].join(''), () => reply('226 done')));
            break;
          }
          case 'RETR': {
            const target = resolve(arg);
            const offset = rest;
            rest = 0;
            if (!(target in tree)) { passive?.then((socket) => socket.destroy()); passive = null; reply('550 No such file or directory'); break; }
            reads.push(target);
            withData((socket) => {
              let failed = false;
              socket.on('error', () => { failed = true; });
              socket.on('close', () => reply(failed || !socket.writableFinished ? '550 Broken pipe' : '226 done'));
              socket.end(tree[target].subarray(offset));
            });
            break;
          }
          default: reply('502 Command not recognized');
        }
      }
    });
    control.on('error', () => {});
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { port: server.address().port, reads, tree, times, stats, close: () => new Promise((done) => { server.close(done); server.closeAllConnections?.(); }) };
}

const DAY = Date.UTC(2026, 10, 20, 18, 30);
function consoleTree() {
  return {
    '/user/home/118e876e/username.dat': Buffer.concat([Buffer.from('Player One'), Buffer.alloc(7)]),
    '/user/home/118e876f/username.dat': Buffer.concat([Buffer.from('Guest'), Buffer.alloc(12)]),
    '/user/home/118e876e/trophy2/nobackup/data/NPWR11111_00/TRPTITLE.DAT': buildProgress('NPWR11111_00', [{ id: 0 }, { id: 1, earnedAt: DAY }, { id: 2 }]),
    '/system_data/priv/appmeta/PPSA11111/trophy2/npbind.dat': Buffer.concat([Buffer.alloc(20, 1), Buffer.from('NPWR11111_00'), Buffer.alloc(30)]),
    '/system_data/priv/appmeta/PPSA11111/param.json': Buffer.from('{}'),
    '/system_data/priv/appmeta/CUSA22222/npbind.dat': Buffer.concat([Buffer.alloc(8), Buffer.from('NPWR22222_00'), Buffer.alloc(8)]),
    '/system_data/priv/appmeta/PPSA99999/param.json': Buffer.from('{}'),
    '/user/trophy2/nobackup/conf/NPWR11111_00/TROPHY.UCP': trophySet('NPWR11111_00', 'Test Quest', [{ id: 0, grade: 'P' }, { id: 1, grade: 'B' }, { id: 2, grade: 'G', hidden: true }]),
  };
}

function fakeConsoles(port, { online = true } = {}) {
  const entry = { id: 'c1', name: 'Test PS5', host: '127.0.0.1', port: 8844, ftpPort: port, status: { online } };
  return Object.assign(new EventEmitter(), { list: () => [entry], get: () => entry, has: (id) => id === 'c1', entry });
}

async function syncAndWait(collector) {
  collector.sync('c1');
  for (let i = 0; i < 200 && collector.status('c1').syncing; i++) await new Promise((done) => setTimeout(done, 25));
  return collector.snapshot().consoles.c1;
}

test('progress files give earned trophies and their dates', () => {
  const progress = readProgress(buildProgress('NPWR12345_00', [{ id: 0 }, { id: 3, earnedAt: DAY }]));
  assert.equal(progress.setId, 'NPWR12345_00');
  assert.deepEqual(progress.trophies.get(0), { earned: false, earnedAt: 0 });
  assert.deepEqual(progress.trophies.get(3), { earned: true, earnedAt: DAY });
  assert.throws(() => readProgress(Buffer.from('nope'.repeat(20))), /Not a TRPTITLE/);
  const torn = buildProgress('NPWR12345_00', [{ id: 0 }]);
  torn[0x500] ^= 1;
  assert.throws(() => readProgress(torn), /checksum/);
});

test('set archives give the table, the language and the trophy list', () => {
  const ucp = trophySet('NPWR12345_00', 'Test Quest', [{ id: 0, grade: 'P' }, { id: 1, grade: 'S', hidden: true }]);
  const table = readUcpTable(ucp);
  assert.ok(table.has('tropconf.json') && table.has('trop0001.png'));
  const conf = JSON.parse(ucp.subarray(table.get('tropconf.json').offset, table.get('tropconf.json').offset + table.get('tropconf.json').size));
  assert.equal(pickLanguage(table, conf.defaultLanguage), 'en-US');
  assert.equal(pickLanguage(new Map([['tropmeta_fr-FR.json', {}]]), 'de-DE'), 'fr-FR');
  const meta = JSON.parse(ucp.subarray(table.get('tropmeta_en-US.json').offset, table.get('tropmeta_en-US.json').offset + table.get('tropmeta_en-US.json').size));
  const set = describeSet(conf, meta);
  assert.equal(set.name, 'Test Quest');
  assert.deepEqual(set.trophies.map((t) => [t.id, t.grade, t.hidden, t.name]), [[0, 'platinum', false, 'Test Quest 0'], [1, 'silver', true, 'Test Quest 1']]);
  assert.equal(setIdFromNpbind(Buffer.concat([Buffer.alloc(3), Buffer.from('xxNPWR54321_01yy')])), 'NPWR54321_01');
  assert.equal(setIdFromNpbind(Buffer.alloc(16)), '');
  assert.equal(userName(Buffer.concat([Buffer.from('Ana'), Buffer.alloc(5)])), 'Ana');
});

test('the FTP client lists folders and reads byte ranges the way ftpsrv needs', async (t) => {
  const ftpServer = await startFtpServer({ '/a/b/file.bin': Buffer.from('0123456789'), '/a/other.txt': Buffer.from('x') });
  t.after(() => ftpServer.close());
  const ftp = new FtpClient({ timeout: 3000 });
  await ftp.connect('127.0.0.1', ftpServer.port);
  assert.deepEqual((await ftp.list('/a')).map((entry) => [entry.name, entry.type]).sort(), [['b', 'dir'], ['other.txt', 'file']]);
  const [file] = await ftp.list('/a/b');
  assert.deepEqual([file.name, file.size, file.modified], ['file.bin', 10, Date.UTC(2026, 10, 28, 12, 0, 0)]);
  assert.equal((await ftp.read('/a/b/file.bin')).toString(), '0123456789');
  assert.equal((await ftp.read('/a/b/file.bin', { offset: 3, length: 4 })).toString(), '3456');
  await assert.rejects(ftp.read('/a/missing.bin'), /No such file/);
  assert.equal((await ftp.read('/a/other.txt')).toString(), 'x', 'the session survives an error');
  await ftp.close();
});

test('a sync saves users, game-to-set links, trophy lists, pictures and progress', async (t) => {
  const ftpServer = await startFtpServer(consoleTree());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-trophies-'));
  t.after(async () => { await ftpServer.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const collector = new TrophyCollector({ dataDir, consoles: fakeConsoles(ftpServer.port) });

  const state = await syncAndWait(collector);
  assert.equal(state.error, '');
  assert.ok(state.syncedAt > 0);
  assert.deepEqual(state.users, [{ id: '118e876e', name: 'Player One' }, { id: '118e876f', name: 'Guest' }]);
  assert.deepEqual(state.titles, { PPSA11111: 'NPWR11111_00', CUSA22222: 'NPWR22222_00', PPSA99999: '' });
  const set = collector.snapshot().sets.NPWR11111_00;
  assert.equal(set.name, 'Test Quest');
  assert.equal(set.language, 'en-US');
  assert.deepEqual(set.trophies.map((trophy) => trophy.grade), ['platinum', 'bronze', 'gold']);
  assert.ok(set.icon && set.trophies.every((trophy) => trophy.icon));
  assert.deepEqual(fs.readFileSync(collector.iconFile(set.icon)), PNG(1), 'the en-US game picture is kept');
  assert.equal(fs.readdirSync(path.join(dataDir, 'trophy-icons')).length, 4);
  assert.deepEqual(state.progress['118e876e'].NPWR11111_00.earned, { 1: DAY });
  assert.equal(state.progress['118e876f'], undefined);
  assert.ok(!ftpServer.reads.some((file) => file.includes('icon0_ja-JP')), 'pictures in other languages are skipped');

  // A second sync reads only what changed.
  ftpServer.reads.length = 0;
  const again = await syncAndWait(collector);
  assert.equal(again.error, '');
  assert.deepEqual(ftpServer.reads.filter((file) => file.endsWith('.UCP') || file.endsWith('.DAT') || file.endsWith('npbind.dat')), []);
  // Earning trophies rewrites the progress file; its size can stay the same.
  const progressFile = '/user/home/118e876e/trophy2/nobackup/data/NPWR11111_00/TRPTITLE.DAT';
  ftpServer.tree[progressFile] = buildProgress('NPWR11111_00', [{ id: 0, earnedAt: DAY + 60000 }, { id: 1, earnedAt: DAY }, { id: 2, earnedAt: DAY + 120000 }, { id: 3 }]);
  ftpServer.times[progressFile] = '20261129093000';
  const updated = await syncAndWait(collector);
  assert.deepEqual(Object.keys(updated.progress['118e876e'].NPWR11111_00.earned), ['0', '1', '2']);
  collector.flush();
  assert.ok(fs.existsSync(path.join(dataDir, 'trophies.json')));
});

test('an unreadable file skips only itself and is read again on the next sync', async (t) => {
  const tree = consoleTree();
  const progressFile = '/user/home/118e876e/trophy2/nobackup/data/NPWR11111_00/TRPTITLE.DAT';
  const setFile = '/user/trophy2/nobackup/conf/NPWR33333_00/TROPHY.UCP';
  const goodProgress = tree[progressFile];
  tree[progressFile] = Buffer.from(goodProgress);
  tree[progressFile][0x100] ^= 1; // as if the console rewrote it mid-read
  tree[setFile] = buildUcp({ 'tropconf.json': Buffer.from('{ not json') });
  const ftpServer = await startFtpServer(tree);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-trophies-'));
  t.after(async () => { await ftpServer.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const collector = new TrophyCollector({ dataDir, consoles: fakeConsoles(ftpServer.port) });

  const state = await syncAndWait(collector);
  assert.equal(state.error, '');
  assert.deepEqual(state.skipped.map((entry) => entry.file), ['NPWR33333_00/TROPHY.UCP', '118e876e/NPWR11111_00/TRPTITLE.DAT']);
  assert.match(state.skipped[1].reason, /checksum/);
  assert.equal(collector.snapshot().sets.NPWR11111_00.name, 'Test Quest', 'the readable set is saved');
  assert.equal(collector.snapshot().sets.NPWR33333_00, undefined);
  assert.equal(state.progress['118e876e'].NPWR11111_00, undefined);

  ftpServer.tree[progressFile] = goodProgress;
  ftpServer.tree[setFile] = trophySet('NPWR33333_00', 'Second Quest', [{ id: 0, grade: 'B' }]);
  const fixed = await syncAndWait(collector);
  assert.deepEqual(fixed.skipped, []);
  assert.deepEqual(fixed.progress['118e876e'].NPWR11111_00.earned, { 1: DAY });
  assert.equal(collector.snapshot().sets.NPWR33333_00.name, 'Second Quest');
});

test('pictures are saved small: 256 px for the game, 128 px for trophies', async (t) => {
  // 512x512 like the console's, smooth like real art.
  const picture = (seed) => {
    const rgba = new Uint8Array(512 * 512 * 4);
    for (let p = 0; p < 512 * 512; p++) rgba.set([(p % 512) >> 1, (p >> 10) & 0xff, seed, 255], p * 4);
    return encodePng(512, 512, rgba);
  };
  const tree = consoleTree();
  tree['/user/trophy2/nobackup/conf/NPWR11111_00/TROPHY.UCP'] = trophySet('NPWR11111_00', 'Test Quest', [{ id: 0, grade: 'P' }, { id: 1, grade: 'B' }, { id: 2, grade: 'G' }], {
    'icon0_en-US.png': await picture(1),
    'trop0000.png': await picture(2),
  });
  const ftpServer = await startFtpServer(tree);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-trophies-'));
  t.after(async () => { await ftpServer.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const collector = new TrophyCollector({ dataDir, consoles: fakeConsoles(ftpServer.port) });

  assert.equal((await syncAndWait(collector)).error, '');
  const set = collector.snapshot().sets.NPWR11111_00;
  const size = async (name) => (await decodePng(fs.readFileSync(collector.iconFile(name)))).width;
  assert.equal(await size(set.icon), 256);
  assert.equal(await size(set.trophies[0].icon), 128);
  assert.deepEqual(fs.readFileSync(collector.iconFile(set.trophies[1].icon)), PNG(11), 'a picture that cannot be read is kept as it is');
});

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(what, check, timeout = 4000) {
  for (const start = Date.now(); Date.now() - start < timeout; await wait(10)) if (check()) return;
  throw new Error(`Timed out waiting for ${what}`);
}

test('automatic sync: online consoles only, right after one comes online, then every interval', async (t) => {
  const ftpServer = await startFtpServer(consoleTree());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-trophies-'));
  const consoles = fakeConsoles(ftpServer.port, { online: false });
  const collector = new TrophyCollector({ dataDir, consoles, autoCheckMs: 10 });
  t.after(async () => { collector.stop(); await ftpServer.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const starts = [];
  collector.on('progress', (status) => { if (status.syncing && status.phase === 'Connecting') starts.push(Date.now()); });

  collector.setAutoSync(0.005); // every 300 ms
  assert.equal(collector.autoMinutes, 0.005);
  await wait(120);
  assert.deepEqual([starts.length, ftpServer.stats.connections], [0, 0], 'an offline console is left alone');

  consoles.entry.status = { online: true };
  await until('the first automatic sync', () => collector.status('c1').syncedAt > 0);
  await until('the second automatic sync', () => starts.length >= 2);
  const gap = starts[1] - starts[0];
  assert.ok(gap >= 280 && gap < 2000, `syncs ${gap} ms apart, expected about 300`);

  collector.stop();
  await until('syncs to finish', () => !collector.status('c1').syncing);
  const count = starts.length;
  await wait(450);
  assert.equal(starts.length, count, 'stop() ends automatic sync');
});

test('a sync that finds nothing new neither rewrites the file nor announces a change', async (t) => {
  const ftpServer = await startFtpServer(consoleTree());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-trophies-'));
  t.after(async () => { await ftpServer.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const collector = new TrophyCollector({ dataDir, consoles: fakeConsoles(ftpServer.port) });
  const file = path.join(dataDir, 'trophies.json');

  const savedSyncTime = () => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).consoles.c1.syncedAt; } catch { return 0; }
  };
  const first = await syncAndWait(collector);
  await until('the first sync to be written', () => savedSyncTime() === first.syncedAt);
  const revision = collector.revision;
  let changes = 0;
  collector.on('change', () => changes++);

  // A rewrite would carry the second sync's time; give one time to land.
  const again = await syncAndWait(collector);
  assert.ok(again.syncedAt > first.syncedAt);
  await wait(1000);
  assert.deepEqual([collector.revision, changes, savedSyncTime()], [revision, 0, first.syncedAt]);

  collector.flush(); // shutdown keeps the newer sync time
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).consoles.c1.syncedAt, again.syncedAt);

  // A real change is written and announced again.
  ftpServer.tree['/user/home/118e876e/trophy2/nobackup/data/NPWR11111_00/TRPTITLE.DAT'] = buildProgress('NPWR11111_00', [{ id: 0 }, { id: 1, earnedAt: DAY }, { id: 2, earnedAt: DAY + 1000 }]);
  ftpServer.times['/user/home/118e876e/trophy2/nobackup/data/NPWR11111_00/TRPTITLE.DAT'] = '20261129120000';
  await syncAndWait(collector);
  assert.deepEqual([collector.revision, changes], [revision + 1, 1]);
});

test('opening a trophy page syncs only when automatic sync is on and the data is over two minutes old', async (t) => {
  const ftpServer = await startFtpServer(consoleTree());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-trophies-'));
  const consoles = fakeConsoles(ftpServer.port);
  const collector = new TrophyCollector({ dataDir, consoles, autoCheckMs: 60_000 });
  t.after(async () => { collector.stop(); await ftpServer.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  assert.equal(collector.sync('c1', { auto: true }).syncing, false, 'automatic sync is off');
  collector.setAutoSync(15);
  consoles.entry.status = { online: false };
  assert.equal(collector.sync('c1', { auto: true }).syncing, false, 'the console is offline');
  consoles.entry.status = { online: true };
  assert.equal(collector.sync('c1', { auto: true }).syncing, true, 'never synced');
  await until('the sync', () => !collector.status('c1').syncing);
  assert.equal(collector.sync('c1', { auto: true }).syncing, false, 'synced moments ago');
  assert.equal(collector.sync('c1').syncing, true, 'the Sync button always syncs');
  await until('the sync', () => !collector.status('c1').syncing);
  assert.equal(ftpServer.stats.connections, 2);
});

test('a console without an FTP server reports how to fix it', async (t) => {
  const closed = net.createServer();
  await new Promise((done) => closed.listen(0, '127.0.0.1', done));
  const { port } = closed.address();
  await new Promise((done) => closed.close(done));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-trophies-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const collector = new TrophyCollector({ dataDir, consoles: fakeConsoles(port) });
  const state = await syncAndWait(collector);
  assert.match(state.error, /No FTP server answers on port \d+\. Load ftpsrv on the console\./);
  assert.equal(state.syncedAt, 0);
});
