// The Windows program's app archive (packaging/build.mjs writes it,
// packaging/sea/main.cjs unpacks it) and the bootstrap's choices: where the
// app and its data go, and what PKG Shelf is started with.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { pack, PACK_MAGIC } from '../packaging/build.mjs';

const bootstrap = createRequire(import.meta.url)('../packaging/sea/main.cjs');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-pack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the app archive unpacks to the same files', (t) => {
  const dir = scratch(t);
  const source = path.join(dir, 'source');
  fs.mkdirSync(path.join(source, 'server', 'parser'), { recursive: true });
  fs.writeFileSync(path.join(source, 'server', 'index.js'), 'console.log("hi")\n');
  fs.writeFileSync(path.join(source, 'server', 'parser', 'pkg_parser.wasm'), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  fs.writeFileSync(path.join(source, 'tool.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const archive = pack(source, { 'start.cjs': 'module.exports = (url) => import(url);\n' });
  assert.equal(archive.files, 4);
  assert.match(archive.id, /^[0-9a-f]{12}$/);
  assert.equal(pack(source, { 'start.cjs': 'module.exports = (url) => import(url);\n' }).id, archive.id, 'the same files, the same build');
  assert.equal(bootstrap.MAGIC, PACK_MAGIC);

  const target = path.join(dir, 'target');
  assert.equal(bootstrap.unpack(archive.compressed, target), 4);
  assert.equal(fs.readFileSync(path.join(target, 'server', 'index.js'), 'utf8'), 'console.log("hi")\n');
  assert.deepEqual([...fs.readFileSync(path.join(target, 'server', 'parser', 'pkg_parser.wasm'))], [0, 97, 115, 109, 1, 0, 0, 0]);
  assert.equal(fs.readFileSync(path.join(target, 'start.cjs'), 'utf8'), 'module.exports = (url) => import(url);\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(target, 'tool.sh')).mode & 0o777, 0o755);
});

test('a damaged archive or one that writes outside its folder is refused', (t) => {
  const dir = scratch(t);
  assert.throws(() => bootstrap.unpack(zlib.brotliCompressSync(Buffer.from('NOTAPACK....')), dir), /damaged/);
  const header = Buffer.from(JSON.stringify({ files: [['../escape.txt', 2, 0o644]] }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  const evil = zlib.brotliCompressSync(Buffer.concat([Buffer.from(PACK_MAGIC, 'latin1'), length, header, Buffer.from('hi')]));
  assert.throws(() => bootstrap.unpack(evil, path.join(dir, 'inside')), /Bad file/);
  assert.equal(fs.existsSync(path.join(dir, 'escape.txt')), false);
});

test('each build is unpacked once; older builds are removed', async (t) => {
  const home = scratch(t);
  const source = path.join(home, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'a.txt'), 'one');
  const first = pack(source);
  let unpacked = 0;
  const archive = (built) => () => { unpacked++; return built.compressed; };
  const one = bootstrap.install(home, { version: '1.0.0', id: `1.0.0-${first.id}` }, archive(first));
  assert.equal(path.basename(one), `1.0.0-${first.id}`);
  assert.equal(fs.readFileSync(path.join(one, 'a.txt'), 'utf8'), 'one');
  assert.equal(bootstrap.install(home, { version: '1.0.0', id: `1.0.0-${first.id}` }, archive(first)), one);
  assert.equal(unpacked, 1, 'the second start reuses the unpacked app');

  fs.writeFileSync(path.join(source, 'a.txt'), 'two');
  const second = pack(source);
  const two = bootstrap.install(home, { version: '1.0.1', id: `1.0.1-${second.id}` }, archive(second));
  assert.equal(fs.readFileSync(path.join(two, 'a.txt'), 'utf8'), 'two');
  for (let i = 0; i < 50 && fs.existsSync(one); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(fs.readdirSync(path.join(home, 'app')), [`1.0.1-${second.id}`]);
});

test('the program starts PKG Shelf in desktop mode with its data folder', () => {
  const home = path.join('C:', 'Users', 'me', 'AppData', 'Local', 'PKG Shelf');
  assert.deepEqual(bootstrap.arguments([], {}, home), ['--desktop', '--data', path.join(home, 'data')]);
  assert.deepEqual(bootstrap.arguments(['--port', '9000', '--no-open'], {}, home), ['--desktop', '--data', path.join(home, 'data'), '--port', '9000', '--no-open']);
  assert.deepEqual(bootstrap.arguments(['--data', 'D:\\shelf'], {}, home), ['--desktop', '--data', 'D:\\shelf']);
  assert.deepEqual(bootstrap.arguments(['--data=D:\\shelf'], {}, home), ['--desktop', '--data=D:\\shelf']);
  assert.deepEqual(bootstrap.arguments([], { PKGSHELF_DATA: 'E:\\x' }, home), ['--desktop']);

  assert.equal(bootstrap.homeFolder({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'win32'), path.join('C:\\Users\\me\\AppData\\Local', 'PKG Shelf'));
  assert.equal(bootstrap.homeFolder({ XDG_DATA_HOME: '/home/me/.data' }, 'linux'), path.join('/home/me/.data', 'pkg-shelf'));
});
