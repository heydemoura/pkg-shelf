// Tests for server/parser: PKG Manager's package parser compiled to WebAssembly.
//
// Every fixture is synthetic and built here, in a temp dir. The last section compiles the same
// vendored sources natively (skipped without a C compiler) and requires both builds to agree
// field by field: on the fixtures of this file, on fixtures written by upstream's own
// test_fixture.h builders, and on a few hundred seeded mutations of them.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { UPSTREAM, createPkgParser, createSyncPkgParser } from '../server/parser/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const parserDir = path.join(here, '..', 'server', 'parser');
const vendorDir = path.join(parserDir, 'vendor', 'pkg-manager');
const upstreamTestDir = path.join(here, 'fixtures', 'parser', 'pkg-manager');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-parser-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const sync = createSyncPkgParser();
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const GIB = 2 ** 30;

// ---------------------------------------------------------------------------------------------
// Fixture builders. Layouts follow what pkg_parser.c reads (and upstream's tests/test_fixture.h).

// A real 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PS4_CONTENT_ID = 'EP0001-CUSA90002_00-BOUNCEQUEST00001';
const PS5_CONTENT_ID = 'EP9000-PPSA90011_00-NEBULAVIEW000001';

const u64 = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

// param.sfo: 20-byte header, 16-byte index entries, key table, data table.
function buildSfo(pairs) {
  const index = [];
  const keys = [];
  const values = [];
  let keyOffset = 0;
  let dataOffset = 0;
  for (const [key, value] of pairs) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(`${value}\0`);
    const entry = Buffer.alloc(16);
    entry.writeUInt16LE(keyOffset, 0);
    entry.writeUInt16LE(0x0204, 2); // UTF-8 string
    entry.writeUInt32LE(data.length, 4);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(dataOffset, 12);
    index.push(entry);
    keys.push(Buffer.from(`${key}\0`));
    values.push(data);
    keyOffset += key.length + 1;
    dataOffset += data.length;
  }
  const header = Buffer.alloc(20);
  header.write('\0PSF', 0, 'latin1');
  header.writeUInt32LE(0x0101, 4);
  header.writeUInt32LE(20 + 16 * pairs.length, 8);
  header.writeUInt32LE(20 + 16 * pairs.length + keyOffset, 12);
  header.writeUInt32LE(pairs.length, 16);
  return Buffer.concat([header, ...index, ...keys, ...values]);
}

// "\x7fCNT" container: header, entry table, name table (entry 0x0200), then each entry's data.
// Returns the bytes, where each named entry landed, and the byte range of every part (all
// CNT-relative).
function buildCnt({ type = 0, flags = 0, contentId = '', entries }) {
  const names = [Buffer.from('\0')];
  let namesSize = 1;
  const rows = entries.map((entry) => {
    if (!entry.name) return { ...entry, nameOffset: 0 };
    const nameOffset = namesSize;
    names.push(Buffer.from(`${entry.name}\0`));
    namesSize += entry.name.length + 1;
    return { ...entry, nameOffset };
  });
  rows.unshift({ id: 0x0200, nameOffset: 0, data: Buffer.concat(names) });

  const header = Buffer.alloc(0x80);
  header.write('\x7fCNT', 0, 'latin1');
  header.writeUInt32BE(type, 0x04);
  header.writeUInt32BE(rows.length, 0x10);
  header.writeUInt32BE(0x80, 0x18);
  header.write(contentId, 0x40, 'latin1');
  header.writeUInt32BE(flags, 0x78);

  const table = [];
  const where = {};
  let offset = 0x80 + rows.length * 32;
  const ranges = [[0, 0x80], [0x80, offset]];
  for (const row of rows) {
    const entry = Buffer.alloc(32);
    entry.writeUInt32BE(row.id, 0);
    entry.writeUInt32BE(row.nameOffset, 4);
    entry.writeUInt32BE(offset, 16);
    entry.writeUInt32BE(row.data.length, 20);
    table.push(entry);
    if (row.name) where[row.name] = { offset, size: row.data.length };
    ranges.push([offset, offset + row.data.length]);
    offset += row.data.length;
  }
  return { bytes: Buffer.concat([header, ...table, ...rows.map((row) => row.data)]), where, ranges };
}

function ps4Sfo({ title = 'Bounce Quest™', category = 'gd', appVer = '01.02', localized = [] } = {}) {
  return buildSfo([
    ['APP_VER', appVer],
    ['CATEGORY', category],
    ['CONTENT_ID', PS4_CONTENT_ID],
    ...(title === null ? [] : [['TITLE', title]]),
    ...localized,
    ['TITLE_ID', 'CUSA90002'],
    ['VERSION', '01.00'],
  ]);
}

function ps4Cnt({ sfo = ps4Sfo(), icon = PNG, type = 0, flags = 0, extra = [] } = {}) {
  return buildCnt({
    type,
    flags,
    contentId: PS4_CONTENT_ID,
    entries: [
      { id: 0x1000, name: 'param.sfo', data: sfo },
      ...(icon ? [{ id: 0x1200, name: 'icon0.png', data: icon }] : []),
      ...extra,
    ],
  });
}

// Pretty-printed like a real param.json; `undefined` drops a key.
function ps5Json(overrides = {}) {
  return Buffer.from(JSON.stringify({
    applicationCategoryType: 0,
    applicationDrmType: 'standard',
    contentId: PS5_CONTENT_ID,
    contentVersion: '01.003.000',
    localizedParameters: {
      'en-US': { titleName: 'Nebula View' },
      defaultLanguage: 'en-US',
      'ja-JP': { titleName: 'ネビュラビュー' },
      'pt-BR': { titleName: 'Visão "Nebulosa"' },
    },
    titleId: 'PPSA90011',
    ...overrides,
  }, null, 2));
}

function ps5Cnt({ json = ps5Json(), icon = PNG, type = 0, flags = 0 } = {}) {
  return buildCnt({
    type,
    flags,
    contentId: PS5_CONTENT_ID,
    entries: [
      { id: 0x2000, name: 'param.json', data: json },
      ...(icon ? [{ id: 0x1200, name: 'icon0.png', data: icon }] : []),
    ],
  });
}

// "\x7fFIH" header pointing at a CNT. `at` is the header slot holding the CNT offset: 0x58 is
// the standard one, anything else is found by the parser's table scan.
function fih(cnt, { cntOffset = 0x10000, at = 0x58 } = {}) {
  const header = Buffer.alloc(0x200);
  header.write('\x7fFIH', 0, 'latin1');
  header.writeUInt16LE(3, 6);
  u64(cntOffset).copy(header, at);
  return Buffer.concat([header, Buffer.alloc(cntOffset - header.length), cnt]);
}

// PS5MPKG1 part header (multipart_header_t, packed, 4096 bytes).
function multipartHeader(fields = {}) {
  const header = Buffer.alloc(4096);
  header.write('PS5MPKG1', 0, 'latin1');
  header.writeUInt32LE(fields.headerVersion ?? 1, 8);
  header.writeUInt32LE(fields.partIndex ?? 1, 12);
  header.writeUInt32LE(fields.totalParts ?? 1, 16);
  header.writeUInt32LE(fields.compression ?? 0, 20);
  header.writeUInt32LE(fields.chunkSize ?? 2 * 1024 * 1024, 24);
  u64(fields.partDataSize ?? 0).copy(header, 32);
  u64(fields.totalPkgSize ?? 0).copy(header, 40);
  u64(fields.totalArchiveSize ?? 0).copy(header, 48);
  header.write(fields.pkgFilename ?? '', 56, 255);
  header.write(fields.titleId ?? '', 312, 31);
  header.write(fields.titleName ?? '', 344, 255);
  header.write(fields.contentId ?? '', 600, 63);
  header.writeUInt32LE(fields.iconOffset ?? 0, 680);
  header.writeUInt32LE(fields.iconSize ?? 0, 684);
  header.write(fields.appVersion ?? '', 688, 31);
  header.write(fields.pkgType ?? '', 720, 15);
  header.writeUInt32LE(fields.dataOffset ?? 4096, 744);
  return header;
}

// PS5 image with an unencrypted main SELF, as upstream's fixture_write_ps5_image(): the parser
// finds the SELF at the image start, follows its program headers to the process parameters and
// reads the SDK version there. Returns [position, bytes] segments so it can be written sparsely.
function sdkImage({
  lih = false, cnt, cntOffset = 0x80000, innerOffset = 0x10000, selfOffset = 0x20000,
  sdkOffset = selfOffset + 0x4000, sdk, segmentFlags = 0x804,
}) {
  const header = Buffer.alloc(0x80);
  header.write(lih ? '\x7fLIH' : '\x7fFIH', 0, 'latin1');
  header.writeUInt16LE(lih ? 1 : 3, 6);
  u64(cntOffset).copy(header, lih ? 0x30 : 0x58);
  const segments = [[0, header]];
  if (lih) {
    u64(innerOffset).copy(header, 0x20);
    const inner = Buffer.alloc(0x80);
    inner.write('\x7fFIH', 0, 'latin1');
    inner.writeUInt16LE(3, 6);
    u64(selfOffset - innerOffset).copy(inner, 0x10);
    segments.push([innerOffset, inner]);
  } else {
    u64(selfOffset).copy(header, 0x10);
  }

  const segmentOffset = sdkOffset - selfOffset - 0x20;
  const self = Buffer.alloc(8192);
  self.writeUInt32LE(0xeef51454, 0);
  u64(segmentOffset + 0x1000).copy(self, 16); // SELF size
  self.writeUInt16LE(1, 24); // one segment
  u64(segmentFlags).copy(self, 32); // 0x800: has blocks; 0x2 encrypted, 0x8 compressed
  u64(segmentOffset).copy(self, 40);
  u64(0x1000).copy(self, 48);
  u64(0x1000).copy(self, 56);
  self.write('\x7fELF\x02\x01\x01', 64, 'latin1');
  self.writeUInt16LE(62, 64 + 18); // x86-64
  u64(64).copy(self, 64 + 32); // e_phoff
  self.writeUInt16LE(56, 64 + 54);
  self.writeUInt16LE(2, 64 + 56);
  self.writeUInt32LE(1, 128); // PT_LOAD
  u64(0x1000).copy(self, 128 + 8);
  u64(0x1000).copy(self, 128 + 32);
  self.writeUInt32LE(0x61000001, 184); // PT_SCE_PROCPARAM
  u64(0x1020).copy(self, 184 + 8);
  u64(32).copy(self, 184 + 32);
  segments.push([selfOffset, self]);

  const procParam = Buffer.alloc(32);
  u64(32).copy(procParam, 0);
  procParam.writeUInt32LE(0x4942524f, 8);
  procParam.writeUInt32LE(sdk, 20);
  segments.push([sdkOffset, procParam], [cntOffset, cnt]);
  return segments;
}

function flatten(segments) {
  const bytes = Buffer.alloc(Math.max(...segments.map(([position, part]) => position + part.length)));
  for (const [position, part] of segments) part.copy(bytes, position);
  return bytes;
}

function write(name, bytes) {
  const file = path.join(tmp, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

// Tests never write real gigabytes: big files are holes with a few bytes in them. Whether the
// temp dir keeps a hole as a hole is settled with a small file before any big one exists.
const sparseFiles = process.platform !== 'win32' && (() => {
  const probe = path.join(tmp, 'sparse-probe');
  const fd = fs.openSync(probe, 'w');
  try {
    fs.ftruncateSync(fd, 64 * 1024 * 1024);
    return fs.fstatSync(fd).blocks * 512 < 1024 * 1024;
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
    fs.rmSync(probe, { force: true });
  }
})();

// Writes segments into a sparse file of `size` bytes; null where that is not possible.
function writeSparse(name, size, segments) {
  if (!sparseFiles) return null;
  const file = path.join(tmp, name);
  const fd = fs.openSync(file, 'w');
  try {
    fs.ftruncateSync(fd, size);
    for (const [position, part] of segments) fs.writeSync(fd, part, 0, part.length, position);
    return file;
  } catch {
    fs.rmSync(file, { force: true });
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------------------------
// The fixtures. Everything in `files` also goes through the native parity check.

const ps4Base = ps4Cnt({
  sfo: ps4Sfo({ localized: [['TITLE_00', 'バウンスクエスト'], ['TITLE_17', 'Missão Salto']] }),
});
const ps5Base = ps5Cnt();
const sdkCnt = ps5Cnt({ json: ps5Json({ titleId: 'PPSA90090', contentVersion: '07.000.004' }) });
const multipartFields = {
  partIndex: 1, totalParts: 3, totalPkgSize: 50 * GIB, pkgFilename: 'WaveCast.pkg',
  titleId: 'PPSA90012', titleName: 'WaveCast', contentId: 'EP9000-PPSA90012_00-WAVECAST00000001',
  iconOffset: 4096, iconSize: PNG.length, appVersion: '01.003.000', pkgType: 'update',
  dataOffset: 4096 + PNG.length,
};

// A param.json title written with JSON escapes (backslash-u, backslash-quote, backslash-t).
const ESCAPED_TITLE = ['Caf', 'u00e9 ', '"Tab', 'tLine', '"'].join('\\');

// Longer than pkg_detail_t.path (512 bytes), with multi-byte characters around the cut.
const LONG_NAME = `${'Jogo Ação '.repeat(20)}.pkg`;
const LONG_PATH = path.join('d'.repeat(200), 'e'.repeat(200), 'f'.repeat(200), LONG_NAME);

// A package whose icon entry claims `iconSize` bytes. Only the start of the icon is written;
// the rest of the file is a hole.
const ICON_CAP = 10 * 1024 * 1024;
function writeBigIcon(name, iconSize) {
  const cnt = ps4Cnt(); // the icon is its last entry (table row 2)
  cnt.bytes.writeUInt32BE(iconSize, 0x80 + 2 * 32 + 20);
  return writeSparse(name, cnt.where['icon0.png'].offset + iconSize, [[0, cnt.bytes]]);
}

// Beyond 4 GiB: SELF, process parameters, CNT, param.json and icon all sit past the 32-bit limit.
const FAR_SELF = 4 * GIB + 0x20000;
const FAR_CNT = 5 * GIB;
const FAR_SIZE = 6 * GIB;

const files = {
  ps4Base: write('ps4-base.pkg', ps4Base.bytes),
  ps4LocalizedOnly: write('ps4-localized-only.pkg', ps4Cnt({
    sfo: ps4Sfo({ title: null, localized: [['TITLE_00', '日本語タイトル'], ['TITLE_01', 'English Title'], ['TITLE_30', 'ignored']] }),
  }).bytes),
  ps4Update: write('ps4-update.pkg', ps4Cnt({ sfo: ps4Sfo({ category: 'gp', appVer: '01.06' }) }).bytes),
  ps4Dlc: write('ps4-dlc.pkg', ps4Cnt({ sfo: ps4Sfo({ category: 'ac' }), icon: null }).bytes),
  ps4BaseType1: write('ps4-base-type1.pkg', ps4Cnt({ type: 1 }).bytes),
  ps4Flags100000: write('ps4-flags-100000.pkg', ps4Cnt({ flags: 0x00100000 }).bytes),
  ps4Flags40000000: write('ps4-flags-40000000.pkg', ps4Cnt({ flags: 0x40000000 }).bytes),
  ps4DeltaType: write('ps4-delta-type.pkg', ps4Cnt({ type: 0x1e }).bytes),
  ps4PlaygoChunk: write('ps4-playgo-chunk.pkg', ps4Cnt({
    extra: [{ id: 0x1008, name: 'app/playgo-chunk.dat', data: Buffer.alloc(16) }],
  }).bytes),
  ps4NotPngIcon: write('ps4-not-png-icon.pkg', ps4Cnt({ icon: Buffer.alloc(256, 0x41) }).bytes),

  ps5Base: write('ps5-base.pkg', fih(ps5Base.bytes)),
  ps5TableScan: write('ps5-table-scan.pkg', fih(ps5Base.bytes, { cntOffset: 0x20000, at: 0x98 })),
  ps5DlcType1: write('ps5-dlc-type1.pkg', fih(ps5Cnt({
    type: 0x00020001,
    json: ps5Json({ applicationCategoryType: undefined, applicationDrmType: undefined, category: 'gd' }),
  }).bytes)),
  ps5BaseType1: write('ps5-base-type1.pkg', fih(ps5Cnt({ type: 0x00020001, json: ps5Json({ category: 'gd' }) }).bytes)),
  ps5Dlc: write('ps5-dlc.pkg', fih(ps5Cnt({ json: ps5Json({ category: 'ac' }) }).bytes)),
  ps5Quirks: write('ps5-quirks.pkg', ps5Cnt({
    json: Buffer.from(`{"titleId":"PPSA90013","titleName":"${ESCAPED_TITLE}","contentVersion":"01.000.004"}`),
  }).bytes),

  multipart: write('multipart.pkg.part1', Buffer.concat([multipartHeader(multipartFields), PNG, Buffer.alloc(512, 7)])),
  multipartBare: write('multipart-bare.pkg.part2', multipartHeader({ partIndex: 2, totalParts: 2 })),
  multipartInvalid: write('multipart-invalid.pkg.part1', multipartHeader({ ...multipartFields, partIndex: 0 })),

  sdkFih: write('sdk-fih.pkg', flatten(sdkImage({ cnt: sdkCnt.bytes, sdk: 0x09600001 }))),
  sdkLih: write('sdk-lih.pkg', flatten(sdkImage({ lih: true, cnt: sdkCnt.bytes, sdk: 0x10010001 }))),
  sdkEncrypted: write('sdk-encrypted.pkg', flatten(sdkImage({ cnt: sdkCnt.bytes, sdk: 0x09600001, segmentFlags: 0x806 }))),
  sdkNotBcd: write('sdk-not-bcd.pkg', flatten(sdkImage({ cnt: sdkCnt.bytes, sdk: 0xfa000001 }))),

  empty: write('empty.pkg', Buffer.alloc(0)),
  short: write('short.pkg', Buffer.from('\x7fCNT only a few bytes', 'latin1')),
  garbage: write('garbage.pkg', crypto.createHash('shake256', { outputLength: 4096 }).update('pkg-shelf').digest()),
  zeros: write('zeros.pkg', Buffer.alloc(4096)),
  noEntries: write('no-entries.pkg', buildCnt({ entries: [] }).bytes.fill(0, 0x10, 0x14)),
  truncated: write('truncated.pkg', ps4Base.bytes.subarray(0, 0x90)),
  longPath: write(LONG_PATH, ps4Base.bytes),

  far: writeSparse('far.pkg', FAR_SIZE, sdkImage({
    cnt: sdkCnt.bytes, cntOffset: FAR_CNT, selfOffset: FAR_SELF, sdk: 0x05000033,
  })),
};
if (!files.far) delete files.far;

// Not in `files`: dumping 10 MiB icons as hex would only slow the parity check down.
const bigIcon = writeBigIcon('big-icon.pkg', ICON_CAP - 1);
const cappedIcon = writeBigIcon('capped-icon.pkg', ICON_CAP);

const mtimeOf = (file) => Math.floor(fs.statSync(file).mtimeMs / 1000);

function codeOf(run) {
  try {
    run();
  } catch (error) {
    return error.code;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------

describe('pkg parser module', () => {
  it('names the pinned upstream', () => {
    assert.deepEqual(UPSTREAM, {
      name: 'PKG Manager',
      repo: 'https://github.com/itsPLK/ps5-pkg-manager',
      commit: '914311f945d14a555e1c09635346bb069c3368e8',
      version: '1.5.1',
    });
  });

  it('vendors upstream files unmodified', () => {
    const readme = fs.readFileSync(path.join(vendorDir, 'README.md'), 'utf8');
    assert.ok(readme.includes(UPSTREAM.repo) && readme.includes(UPSTREAM.commit) && readme.includes(`v${UPSTREAM.version}`));
    const rows = [...readme.matchAll(/^\| `([^`]+)` \| `[^`]+` \| `([0-9a-f]{64})` \|$/gm)];
    assert.equal(rows.length, 6);
    for (const [, name, digest] of rows) {
      assert.equal(sha256(fs.readFileSync(path.join(vendorDir, name))), digest, `${name} differs from upstream`);
    }
  });

  it('ships a pkg_parser.wasm built from the sources in the repository', () => {
    const sources = ['vendor/pkg-manager/pkg_parser.c', 'vendor/pkg-manager/pkg_parser.h', 'vendor/pkg-manager/multipart.h',
      'vendor/pkg-manager/smb_client.h', 'bridge.c', 'build.sh'];
    const digest = sha256(Buffer.concat(sources.map((name) => fs.readFileSync(path.join(parserDir, name)))));
    assert.equal(sync.sourceId, digest, 'stale artifact: run `npm run build:parser`');
  });

  it('imports nothing but its four file I/O functions', () => {
    const wasm = new WebAssembly.Module(fs.readFileSync(path.join(parserDir, 'pkg_parser.wasm')));
    assert.deepEqual(
      WebAssembly.Module.imports(wasm).map((entry) => `${entry.module}.${entry.name}`).sort(),
      ['pkgshelf.close', 'pkgshelf.fstat', 'pkgshelf.open', 'pkgshelf.pread'],
    );
  });

  it('opens only the file a call is about, read-only', (t) => {
    const open = t.mock.method(fs, 'openSync');
    const meta = sync.parse(files.ps5Base);
    sync.readIcon(files.ps5Base, meta);
    assert.equal(codeOf(() => sync.parse(files.garbage)), 'EPARSE');
    assert.deepEqual(open.mock.calls.map((call) => call.arguments), [
      [files.ps5Base, 'r'], [files.ps5Base, 'r'], [files.garbage, 'r'],
    ]);
  });

  it('fails loudly when pkg_parser.wasm does not match the host', async () => {
    const wasm = fs.readFileSync(path.join(parserDir, 'pkg_parser.wasm'));
    // bridge.c's k_info starts with { PKGSHELF_ABI = 1, sizeof(pkg_detail_t) = 3400, 23 fields }.
    const info = wasm.indexOf(Buffer.from('01000000480d000017000000', 'hex'));
    assert.ok(info > 0, 'k_info not found in pkg_parser.wasm');
    const otherAbi = Buffer.from(wasm);
    otherAbi[info] = 2;
    const emptyModule = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

    for (const [name, bytes, message] of [
      ['other-abi', otherAbi, /bridge ABI is 2, expected 1/],
      ['empty-module', emptyModule, /file I\/O is not routed through open, pread, fstat, close/],
    ]) {
      const copy = path.join(tmp, name);
      fs.mkdirSync(copy);
      fs.writeFileSync(path.join(copy, 'package.json'), '{"type":"module"}');
      fs.writeFileSync(path.join(copy, 'pkg_parser.wasm'), bytes);
      for (const file of ['index.js', 'worker.js']) fs.copyFileSync(path.join(parserDir, file), path.join(copy, file));
      const module = await import(pathToFileURL(path.join(copy, 'index.js')).href);
      assert.throws(() => module.createSyncPkgParser(), (error) => error.code === 'EABI' && message.test(error.message), name);
      await assert.rejects(module.createPkgParser(), (error) => error.code === 'EWORKER' && message.test(error.message), name);
    }
  });
});

describe('parse()', () => {
  it('reads a PS4 package: CNT + param.sfo with localized titles + icon0.png', () => {
    assert.deepEqual(sync.parse(files.ps4Base), {
      path: files.ps4Base,
      filename: 'ps4-base.pkg',
      title_id: 'CUSA90002',
      title_name: 'Bounce Quest™',
      localized_titles: { 'ja-JP': 'バウンスクエスト', 'pt-BR': 'Missão Salto' },
      default_language: 'en-US',
      content_id: PS4_CONTENT_ID,
      app_version: 'v01.02',
      sdk_version: 0,
      sdk_target: '',
      file_size: ps4Base.bytes.length,
      total_pkg_size: ps4Base.bytes.length,
      icon_offset: ps4Base.where['icon0.png'].offset,
      icon_size: PNG.length,
      has_icon: true,
      is_multipart: false,
      part_index: 0,
      total_parts: 0,
      pkg_type: 'base',
      category: 'gd',
      mtime: mtimeOf(files.ps4Base),
    });
  });

  it('falls back to the en-US TITLE_01 when a param.sfo has no TITLE', () => {
    const meta = sync.parse(files.ps4LocalizedOnly);
    assert.equal(meta.title_name, 'English Title');
    assert.deepEqual(meta.localized_titles, { 'ja-JP': '日本語タイトル', 'en-US': 'English Title' });
  });

  it('reads a PS5 package: FIH container -> CNT + param.json with localizedParameters', () => {
    assert.deepEqual(sync.parse(files.ps5Base), {
      path: files.ps5Base,
      filename: 'ps5-base.pkg',
      title_id: 'PPSA90011',
      title_name: 'Nebula View',
      localized_titles: { 'en-US': 'Nebula View', 'ja-JP': 'ネビュラビュー', 'pt-BR': 'Visão "Nebulosa"' },
      default_language: 'en-US',
      content_id: PS5_CONTENT_ID,
      app_version: 'v1.03',
      sdk_version: 0,
      sdk_target: '',
      file_size: 0x10000 + ps5Base.bytes.length,
      total_pkg_size: 0x10000 + ps5Base.bytes.length,
      icon_offset: 0x10000 + ps5Base.where['icon0.png'].offset,
      icon_size: PNG.length,
      has_icon: true,
      is_multipart: false,
      part_index: 0,
      total_parts: 0,
      pkg_type: 'base',
      category: '',
      mtime: mtimeOf(files.ps5Base),
    });
  });

  it('finds a CNT that is only listed in the FIH entry table', () => {
    const meta = sync.parse(files.ps5TableScan);
    assert.equal(meta.title_id, 'PPSA90011');
    assert.equal(meta.icon_offset, 0x20000 + ps5Base.where['icon0.png'].offset);
  });

  it('classifies base, update and DLC packages like upstream', () => {
    const expected = {
      ps4Base: ['base', 'gd'],
      ps4Update: ['update', 'gp'], // category gp
      ps4Dlc: ['dlc', 'ac'], // category ac
      ps4BaseType1: ['base', 'gd'], // a param.sfo base category outranks CNT type 1
      ps4Flags100000: ['update', 'gd'], // content flags & 0x40100000
      ps4Flags40000000: ['update', 'gd'],
      ps4DeltaType: ['update', 'gd'], // CNT type 0x1e
      ps4PlaygoChunk: ['update', 'gd'], // app/playgo-chunk.dat entry
      ps5Base: ['base', ''],
      ps5DlcType1: ['dlc', 'gd'], // CNT type low byte 1 and no base application metadata
      ps5BaseType1: ['base', 'gd'], // same, but param.json has applicationDrmType
      ps5Dlc: ['dlc', 'ac'],
      sdkLih: ['update', ''], // an LIH container is a patch
    };
    for (const [name, [pkgType, category]] of Object.entries(expected)) {
      const meta = sync.parse(files[name]);
      assert.deepEqual([meta.pkg_type, meta.category], [pkgType, category], name);
    }
    assert.equal(sync.parse(files.ps4Update).app_version, 'v01.06');
    assert.equal(sync.parse(files.ps4Dlc).has_icon, false);
  });

  it('reads a PS5MPKG1 multipart header', () => {
    const size = fs.statSync(files.multipart).size;
    assert.deepEqual(sync.parse(files.multipart), {
      path: files.multipart,
      filename: 'multipart.pkg.part1',
      title_id: 'PPSA90012',
      title_name: 'WaveCast',
      localized_titles: {},
      default_language: '',
      content_id: 'EP9000-PPSA90012_00-WAVECAST00000001',
      app_version: '01.003.000', // copied from the header as the splitter wrote it
      sdk_version: 0,
      sdk_target: '',
      file_size: size,
      total_pkg_size: 50 * GIB,
      icon_offset: 4096,
      icon_size: PNG.length,
      has_icon: true,
      is_multipart: true,
      part_index: 1,
      total_parts: 3,
      pkg_type: 'update',
      category: '',
      mtime: mtimeOf(files.multipart),
    });

    const bare = sync.parse(files.multipartBare);
    assert.deepEqual(
      [bare.title_id, bare.title_name, bare.pkg_type, bare.part_index, bare.total_parts, bare.has_icon, bare.total_pkg_size],
      ['UNKNOWN', 'UNKNOWN', 'base', 2, 2, false, 4096],
    );
    assert.equal(codeOf(() => sync.parse(files.multipartInvalid)), 'EPARSE');
  });

  it('probes the SDK version of a PS5 image', () => {
    const fihMeta = sync.parse(files.sdkFih);
    assert.deepEqual(
      [fihMeta.sdk_version, fihMeta.sdk_target, fihMeta.pkg_type, fihMeta.app_version, fihMeta.title_id],
      [0x09600001, '9.xx', 'base', 'v7.04', 'PPSA90090'],
    );
    const lihMeta = sync.parse(files.sdkLih);
    assert.deepEqual([lihMeta.sdk_version, lihMeta.sdk_target, lihMeta.pkg_type], [0x10010001, '10.xx', 'update']);
    // Encrypted process parameters and non-BCD majors are not interpreted.
    for (const name of ['sdkEncrypted', 'sdkNotBcd']) {
      const meta = sync.parse(files[name]);
      assert.deepEqual([meta.sdk_version, meta.sdk_target, meta.title_id], [0, '', 'PPSA90090'], name);
    }
  });

  it('keeps upstream quirks: version formatting and unescaped JSON escapes', () => {
    const version = (contentVersion) =>
      sync.parse(write('version.pkg', ps5Cnt({ json: ps5Json({ contentVersion }) }).bytes)).app_version;
    assert.equal(version('01.000.000'), 'v1.00');
    assert.equal(version('01.003.000'), 'v1.03');
    assert.equal(version('01.000.004'), 'v1.04'); // same string as 01.004.000
    assert.equal(version('01.002.003'), 'v1.2.3');
    assert.equal(version('1.05'), 'v1.05');
    assert.equal(version('V2.5'), 'V2.5');

    // The parser drops the backslash of every escape, so \uXXXX and \t come out as letters.
    const meta = sync.parse(files.ps5Quirks);
    assert.equal(meta.title_name, 'Cafu00e9 "TabtLine"');
    assert.equal(meta.app_version, 'v1.04');
    assert.deepEqual(meta.localized_titles, {});
  });

  it('rejects files that are not packages with EPARSE', () => {
    for (const name of ['empty', 'short', 'garbage', 'zeros', 'noEntries', 'truncated']) {
      assert.throws(() => sync.parse(files[name]), (error) => {
        assert.equal(error.code, 'EPARSE', name);
        assert.equal(error.path, files[name]);
        return error instanceof Error;
      });
    }
  });

  it('reports missing and non-regular files with their fs error code', () => {
    assert.equal(codeOf(() => sync.parse(path.join(tmp, 'missing.pkg'))), 'ENOENT');
    assert.equal(codeOf(() => sync.parse(tmp)), 'EISDIR');
    assert.equal(codeOf(() => sync.parse(path.join(files.ps4Base, 'child.pkg'))), 'ENOTDIR');
    // Devices and FIFOs are refused before open(), which could block on them.
    if (process.platform !== 'win32') assert.equal(codeOf(() => sync.parse('/dev/null')), 'EINVAL');
    assert.throws(() => sync.parse(undefined), TypeError);
    assert.throws(() => sync.parse(''), TypeError);
  });

  it('reports a read error during the parse as that fs error, then keeps working', {
    skip: process.platform !== 'linux' && 'needs /proc/self/mem',
  }, () => {
    // A regular file according to stat(), but reading its first page fails with EIO.
    assert.equal(codeOf(() => sync.parse('/proc/self/mem')), 'EIO');
    assert.equal(sync.parse(files.ps4Base).title_id, 'CUSA90002');
  });

  it('takes path and filename from the caller, not from the 512-byte C buffer', () => {
    const meta = sync.parse(files.longPath);
    assert.ok(Buffer.byteLength(files.longPath) > 512);
    assert.deepEqual([meta.path, meta.filename, meta.title_id], [files.longPath, LONG_NAME, 'CUSA90002']);

    const relative = path.relative(process.cwd(), files.ps4Base);
    assert.equal(sync.parse(relative).path, relative);
  });

  it('reads metadata, SDK and icon beyond 4 GiB in a sparse file', { skip: !files.far && 'no sparse file support here' }, () => {
    assert.ok(fs.statSync(files.far).blocks * 512 < 16 * 1024 * 1024, 'fixture must stay sparse');
    const meta = sync.parse(files.far);
    assert.deepEqual(
      [meta.title_id, meta.app_version, meta.pkg_type, meta.sdk_version, meta.sdk_target],
      ['PPSA90090', 'v7.04', 'base', 0x05000033, '5.xx'],
    );
    assert.deepEqual(
      [meta.file_size, meta.total_pkg_size, meta.icon_offset, meta.icon_size, meta.has_icon],
      [FAR_SIZE, FAR_SIZE, FAR_CNT + sdkCnt.where['icon0.png'].offset, PNG.length, true],
    );
    assert.ok(meta.icon_offset > 2 ** 32);
    assert.deepEqual(sync.readIcon(files.far, meta), PNG);
  });
});

describe('readIcon()', () => {
  it('returns the PNG the metadata points at', () => {
    for (const name of ['ps4Base', 'ps5Base', 'multipart']) {
      const icon = sync.readIcon(files[name], sync.parse(files[name]));
      assert.ok(Buffer.isBuffer(icon), name);
      assert.deepEqual(icon, PNG, name);
    }
  });

  it('returns null unless the bytes start with the PNG signature', () => {
    const meta = sync.parse(files.ps4NotPngIcon);
    assert.deepEqual([meta.has_icon, meta.icon_size], [true, 256]);
    assert.equal(sync.readIcon(files.ps4NotPngIcon, meta), null);

    // Offsets that went stale because the file changed after it was parsed.
    const stale = sync.parse(files.ps4Base);
    assert.equal(sync.readIcon(files.ps4Base, { ...stale, icon_offset: stale.icon_offset - 1 }), null);
  });

  it('returns null for ranges outside the file, over the 10 MiB cap, or absent', () => {
    const meta = sync.parse(files.ps4Base);
    const size = meta.file_size;
    assert.deepEqual(sync.readIcon(files.ps4Base, { icon_offset: meta.icon_offset, icon_size: meta.icon_size }), PNG);
    for (const [label, range] of Object.entries({
      'past the end': { icon_offset: size - 4, icon_size: 64 },
      'starts at the end': { icon_offset: size, icon_size: 64 },
      'far past the end': { icon_offset: 2 ** 40, icon_size: 64 },
      'offset 0': { icon_offset: 0, icon_size: 64 },
      '10 MiB': { icon_offset: meta.icon_offset, icon_size: 10 * 1024 * 1024 },
      'shorter than a signature': { icon_offset: meta.icon_offset, icon_size: 7 },
      'negative offset': { icon_offset: -1, icon_size: 64 },
      'fractional size': { icon_offset: meta.icon_offset, icon_size: 68.5 },
      'has_icon false': { ...meta, has_icon: false },
      'no icon fields': {},
    })) {
      assert.equal(sync.readIcon(files.ps4Base, range), null, label);
    }
    assert.equal(sync.readIcon(files.ps4Base, null), null);
    assert.equal(sync.readIcon(files.ps4Dlc, sync.parse(files.ps4Dlc)), null);
  });

  it('reads an icon just under the 10 MiB cap; the parser ignores one at the cap', {
    skip: !(bigIcon && cappedIcon) && 'no sparse file support here',
  }, () => {
    const meta = sync.parse(bigIcon);
    assert.deepEqual([meta.has_icon, meta.icon_size], [true, ICON_CAP - 1]);
    const icon = sync.readIcon(bigIcon, meta);
    assert.equal(icon.length, ICON_CAP - 1);
    assert.ok(icon.subarray(0, PNG.length).equals(PNG));
    assert.ok(icon.subarray(PNG.length).equals(Buffer.alloc(icon.length - PNG.length)));

    const capped = sync.parse(cappedIcon);
    assert.deepEqual([capped.has_icon, capped.icon_size, capped.icon_offset], [false, 0, 0]);
    assert.equal(sync.readIcon(cappedIcon, { ...meta, icon_size: ICON_CAP }), null);
    // The guest's memory grew for the big read; it has to keep working afterwards.
    assert.deepEqual(sync.readIcon(files.ps4Base, sync.parse(files.ps4Base)), PNG);
  });

  it('throws fs errors for a file that cannot be opened', () => {
    const meta = sync.parse(files.ps4Base);
    assert.equal(codeOf(() => sync.readIcon(path.join(tmp, 'missing.pkg'), meta)), 'ENOENT');
  });
});

describe('createPkgParser() worker', () => {
  it('round-trips parse() and readIcon() like the in-thread parser', async () => {
    const parser = await createPkgParser();
    try {
      for (const name of ['ps4Base', 'ps5Base', 'multipart', 'sdkLih']) {
        const meta = await parser.parse(files[name]);
        assert.deepEqual(meta, sync.parse(files[name]), name);
        const icon = await parser.readIcon(files[name], meta);
        assert.ok(Buffer.isBuffer(icon), name);
        assert.deepEqual(icon, PNG, name);
      }
      assert.equal(await parser.readIcon(files.ps4NotPngIcon, await parser.parse(files.ps4NotPngIcon)), null);
      assert.equal(await parser.readIcon(files.ps4Base, null), null);
      if (bigIcon) {
        const icon = await parser.readIcon(bigIcon, await parser.parse(bigIcon));
        assert.deepEqual([icon.length, icon.subarray(0, PNG.length).equals(PNG)], [ICON_CAP - 1, true]);
      }
    } finally {
      await parser.close();
    }
  });

  it('rejects with the same error codes and keeps serving', async () => {
    const parser = await createPkgParser();
    try {
      await assert.rejects(parser.parse(files.garbage), { code: 'EPARSE', path: files.garbage });
      await assert.rejects(parser.parse(path.join(tmp, 'missing.pkg')), { code: 'ENOENT' });
      await assert.rejects(parser.parse(tmp), { code: 'EISDIR' });
      await assert.rejects(parser.parse(42), { name: 'TypeError' });
      await assert.rejects(parser.readIcon(path.join(tmp, 'missing.pkg'), { icon_offset: 8, icon_size: 64 }), { code: 'ENOENT' });
      assert.equal((await parser.parse(files.ps4Base)).title_id, 'CUSA90002');
    } finally {
      await parser.close();
    }
  });

  it('answers queued requests in order', async () => {
    const parser = await createPkgParser();
    try {
      const names = Object.keys(files).filter((name) => codeOf(() => sync.parse(files[name])) === undefined);
      const order = [];
      const metas = await Promise.all(names.map((name) => parser.parse(files[name]).then((meta) => {
        order.push(name);
        return meta;
      })));
      assert.deepEqual(order, names);
      assert.deepEqual(metas, names.map((name) => sync.parse(files[name])));
    } finally {
      await parser.close();
    }
  });

  it('rejects pending requests when the worker dies and starts a new one on the next call', async () => {
    let thread;
    process.once('worker', (worker) => { thread = worker; });
    const parser = await createPkgParser();
    try {
      assert.ok(thread, 'worker thread was not observed');
      thread.terminate(); // stands in for a crash
      await assert.rejects(parser.parse(files.ps4Base), { code: 'EWORKER' });
      assert.deepEqual(await parser.parse(files.ps4Base), sync.parse(files.ps4Base));
    } finally {
      await parser.close();
    }
  });

  it('close() stops the worker; later calls reject', async () => {
    let thread;
    process.once('worker', (worker) => { thread = worker; });
    const parser = await createPkgParser();
    const exited = new Promise((resolve) => thread.once('exit', resolve));
    const pending = parser.parse(files.ps5Base).then(() => 'answered', (error) => error.code);
    await parser.close();
    await exited;
    assert.equal(await pending, 'ECLOSED');
    await assert.rejects(parser.parse(files.ps4Base), { code: 'ECLOSED' });
    await assert.rejects(parser.readIcon(files.ps4Base, {}), { code: 'ECLOSED' });
    await parser.close(); // idempotent
  });

  it('does not keep the process alive while idle, even without close()', () => {
    const script = `
      import { createPkgParser } from ${JSON.stringify(pathToFileURL(path.join(parserDir, 'index.js')).href)};
      const parser = await createPkgParser();
      const meta = await parser.parse(process.argv[1]);
      console.log(meta.title_id);
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script, files.ps4Base], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(output.trim(), 'CUSA90002');
  });
});

// ---------------------------------------------------------------------------------------------
// Native parity: the proof that the WebAssembly build behaves like upstream's native parser.

// Prints one JSON line per file: pkg_parser_parse() status, every pkg_detail_t member (char
// arrays as hex of the whole array, numbers as decimal strings) and what pkg_parser_get_icon()
// returns for the parsed icon range.
const DUMP_C = String.raw`
#include "pkg_parser.h"
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void hex(const void *data, size_t size) {
    const unsigned char *bytes = data;
    putchar('"');
    for (size_t i = 0; i < size; i++) printf("%02x", bytes[i]);
    putchar('"');
}

#define STR(field) do { printf("\"" #field "\":"); hex(d.field, sizeof(d.field)); putchar(','); } while (0)
#define UNSIGNED(field) printf("\"" #field "\":\"%" PRIu64 "\",", (uint64_t)d.field)
#define SIGNED(field) printf("\"" #field "\":\"%d\",", d.field)

int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        pkg_detail_t d;
        memset(&d, 0, sizeof(d));
        int status = pkg_parser_parse(argv[i], &d);
        putchar('{');
        STR(path); STR(filename); STR(title_id); STR(title_name); STR(localized_titles);
        STR(default_language); STR(content_id); STR(app_version); UNSIGNED(sdk_version);
        UNSIGNED(file_size); UNSIGNED(total_pkg_size); UNSIGNED(icon_offset); UNSIGNED(icon_size);
        SIGNED(has_icon); SIGNED(is_valid); SIGNED(is_multipart); UNSIGNED(part_index);
        UNSIGNED(total_parts); UNSIGNED(pkg_type); STR(pkg_type_str); STR(category);
        UNSIGNED(mtime); STR(blurhash);
        uint8_t *icon = NULL;
        size_t icon_size = 0;
        printf("\"icon\":");
        if (pkg_parser_get_icon(argv[i], d.icon_offset, d.icon_size, &icon, &icon_size) == 0) {
            hex(icon, icon_size);
            free(icon);
        } else {
            printf("null");
        }
        printf(",\"status\":%d}\n", status);
    }
    return 0;
}
`;

// Writes the fixtures of upstream's tests/test_pkg_parser.c and tests/test_ps5_patch.c with
// upstream's own builders, and prints each path. A second argument adds the >4 GiB sparse image.
const UPSTREAM_FIXTURES_C = String.raw`
#include "test_fixture.h"
#include "multipart.h"

static const char *dir;

static const char *at(const char *name) {
    static char paths[64][1024];
    static int next;
    char *path = paths[next++ % 64];
    snprintf(path, sizeof(paths[0]), "%s/%s", dir, name);
    puts(path);
    return path;
}

static int write_multipart(const char *path, const char *pkg_type) {
    multipart_header_t header;
    memset(&header, 0, sizeof(header));
    memcpy(header.magic, MULTIPART_MAGIC, MULTIPART_MAGIC_LEN);
    header.header_version = 1;
    header.part_index = 1;
    header.total_parts = 2;
    header.chunk_size = 1024 * 1024;
    header.compression_type = MULTIPART_COMPRESSION_NONE;
    strncpy(header.title_id, "PPSA90012", sizeof(header.title_id) - 1);
    strncpy(header.title_name, "WaveCast Update", sizeof(header.title_name) - 1);
    strncpy(header.pkg_type, pkg_type, sizeof(header.pkg_type) - 1);
    FILE *f = fopen(path, "wb");
    if (!f) return -1;
    int ok = fwrite(&header, 1, sizeof(header), f) == sizeof(header);
    return fclose(f) == 0 && ok ? 0 : -1;
}

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    dir = argv[1];
    int ok = 1;
    ok &= fixture_write_ps5_pkg(at("up-nv.pkg"), "PPSA90011", "NebulaView", "gd", "06.000.000", 1) == 0;
    ok &= fixture_write_ps5_pkg(at("up-wc.pkg"), "PPSA90012", "WaveCast", "gd", "01.003.000", 1) == 0;
    ok &= fixture_write_ps4_pkg(at("up-bq_base.pkg"), "CUSA90002", "BounceQuest", "gd", "01.00") == 0;
    ok &= fixture_write_ps4_pkg(at("up-bq_upd.pkg"), "CUSA90002", "BounceQuest", "gp", "01.06") == 0;
    ok &= fixture_write_ps4_pkg(at("up-ab_bonus.pkg"), "CUSA90003", "Aerobeat: Bonus Tracks", "ac", "01.00") == 0;
    ok &= fixture_write_ps4_pkg(at("up-ab_sunset.pkg"), "CUSA90003", "Aerobeat: Sunset Pack", "ac", "01.00") == 0;
    ok &= fixture_write_ps5_pkg(at("up-wc_dlc_variant.pkg"), "TEST00012", "Synthetic DLC Package", "gd", "01.000.000", 0) == 0;
    ok &= fixture_write_ps5_pkg_multilang(at("up-multilang.pkg"), "PPSA90099", "en-US", "gd", "01.000.000", 0) == 0;
    ok &= write_multipart(at("up-multipart-update.part1"), "update") == 0;
    ok &= write_multipart(at("up-multipart-dlc.part1"), "dlc") == 0;

    ok &= fixture_write_ps5_image(at("up-lih-40000000.pkg"), 1, 0x80000, 0x24000, 0x04000031, 0x40000000) == 0;
    ok &= fixture_write_ps5_image(at("up-lih.pkg"), 1, 0x80000, 0x24000, 0x05000033, 0) == 0;
    ok &= fixture_write_ps5_image(at("up-fih-00100000.pkg"), 0, 0x80000, 0x24000, 0x11000040, 0x00100000) == 0;
    ok &= fixture_write_ps5_image(at("up-fih-40000000.pkg"), 0, 0x80000, 0x24000, 0x11000040, 0x40000000) == 0;
    ok &= fixture_write_ps5_image(at("up-fih-41000000.pkg"), 0, 0x80000, 0x24000, 0x11000040, 0x41000000) == 0;
    ok &= fixture_write_ps5_image(at("up-fih-60000000.pkg"), 0, 0x80000, 0x24000, 0x11000040, 0x60000000) == 0;
    ok &= fixture_write_ps5_image(at("up-fih.pkg"), 0, 0x80000, 0x24000, 0x04000031, 0) == 0;
    ok &= fixture_write_ps5_image(at("up-lih-not-bcd.pkg"), 1, 0x80000, 0x24000, 0xFA000001, 0) == 0;
    if (argc > 2) {
        uint64_t far = (UINT64_C(1) << 32) + 0x24000;
        ok &= fixture_write_ps5_image(at("up-lih-far.pkg"), 1, far + 0x10000, far, 0x05000033, 0x40000000) == 0;
    }
    return ok ? 0 : 1;
}
`;

function findCompiler() {
  const cc = process.env.CC || 'cc';
  return spawnSync(cc, ['--version'], { stdio: 'ignore' }).status === 0 ? cc : null;
}

// Deterministic PRNG (mulberry32), so every run mutates the same bytes.
function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 1-6 edits inside the meaningful byte ranges: random bytes, boundary bytes, whole words
// (sizes, offsets, counts), zeroed runs, and sometimes a truncated file.
function mutate(bytes, ranges, random) {
  const out = Buffer.from(bytes);
  const pick = (count) => Math.floor(random() * count);
  const position = () => {
    const [start, end] = ranges[pick(ranges.length)];
    return start + pick(end - start);
  };
  const words = [0, 1, 0x7f, 0x80, 0xffff, 0x10000, 0x7fffffff, 0x80000000, 0xffffffff, out.length - 1, out.length];
  for (let edits = 1 + pick(6); edits > 0; edits--) {
    const kind = pick(12);
    if (kind < 5) {
      out[position()] = pick(256);
    } else if (kind < 7) {
      out[position()] = [0x00, 0xff, 0x7f, 0x80, 0x22, 0x5c, 0x7b, 0x7d][pick(8)];
    } else if (kind < 11) {
      const offset = Math.min(position() & ~3, out.length - 4);
      const word = words[pick(words.length)] >>> 0;
      if (pick(2)) out.writeUInt32LE(word, offset);
      else out.writeUInt32BE(word, offset);
    } else {
      const offset = position();
      out.fill(0, offset, Math.min(offset + 16, out.length));
    }
  }
  return pick(8) === 0 ? out.subarray(0, pick(out.length + 1)) : out;
}

const cc = findCompiler();
const MUTANTS_PER_LAYOUT = 200;

describe('parity with a native build of the same sources', { skip: !cc && 'no C compiler (cc) found' }, () => {
  let native; // file -> record printed by the native dump
  let upstream; // name -> file written by upstream's builders
  let mutants;

  const isPng = (bytes) => bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG.subarray(0, 8));

  // The WebAssembly side of one native record.
  function wasmRecord(file) {
    const { status, detail } = sync.parseRaw(file);
    const record = { status };
    for (const [name, value] of Object.entries(detail)) {
      record[name] = Buffer.isBuffer(value) ? value.toString('hex') : String(value);
    }
    const icon = sync.readIcon(file, { icon_offset: Number(detail.icon_offset), icon_size: detail.icon_size });
    return { record, icon };
  }

  function assertSame(file) {
    const expected = native.get(file);
    assert.ok(expected, `no native record for ${file}`);
    const { record, icon } = wasmRecord(file);
    const { icon: nativeIconHex, ...fields } = expected;
    const differing = Object.keys(fields).filter((name) => fields[name] !== record[name]);
    assert.deepEqual(
      differing.map((name) => `${name}: native ${fields[name]} / wasm ${record[name]}`), [],
      `${path.basename(file)} parses differently`,
    );
    assert.deepEqual(Object.keys(record).sort(), Object.keys(fields).sort());
    // readIcon() is pkg_parser_get_icon() plus upstream's PNG signature guard.
    const nativeIcon = nativeIconHex === null ? null : Buffer.from(nativeIconHex, 'hex');
    assert.deepEqual(icon, nativeIcon && isPng(nativeIcon) ? nativeIcon : null, `${path.basename(file)}: icon differs`);
    return record;
  }

  function patched(source, name, edits) {
    const bytes = fs.readFileSync(source);
    for (const [offset, patch] of edits) patch.copy(bytes, offset);
    return write(name, bytes);
  }

  before(() => {
    const build = fs.mkdtempSync(path.join(tmp, 'native-'));
    const compile = (name, source, extra = []) => {
      fs.writeFileSync(path.join(build, `${name}.c`), source);
      execFileSync(cc, ['-std=gnu17', '-O0', '-D_FILE_OFFSET_BITS=64', '-I', vendorDir, ...extra,
        path.join(build, `${name}.c`), '-o', path.join(build, name)], { stdio: ['ignore', 'ignore', 'inherit'] });
      return path.join(build, name);
    };
    const dump = compile('dump', DUMP_C, [path.join(vendorDir, 'pkg_parser.c'), path.join(parserDir, 'bridge.c')]);
    const makeFixtures = compile('fixtures', UPSTREAM_FIXTURES_C, ['-I', upstreamTestDir]);

    // Upstream's fixtures, plus the byte patches its tests apply to them.
    const upstreamDir = fs.mkdtempSync(path.join(tmp, 'upstream-'));
    const listed = execFileSync(makeFixtures, files.far ? [upstreamDir, 'far'] : [upstreamDir], { encoding: 'utf8' });
    upstream = Object.fromEntries(listed.trim().split('\n').map((file) => [path.basename(file).replace(/^up-|\.\w+$/g, ''), file]));
    const word = (value) => u64(value);
    Object.assign(upstream, {
      'wc_dlc_variant-type': patched(upstream.wc_dlc_variant, 'up-wc_dlc_variant-type.pkg', [[0x10004, Buffer.from([0, 2, 0, 1])]]),
      'bq_base-type1': patched(upstream.bq_base, 'up-bq_base-type1.pkg', [[4, Buffer.from([0, 0, 0, 1])]]),
      'lih-encrypted': patched(upstream.lih, 'up-lih-encrypted.pkg', [[0x20020, word(0x806)]]),
      'lih-compressed': patched(upstream.lih, 'up-lih-compressed.pkg', [[0x20020, word(0x80c)]]),
      'lih-bad-phoff': patched(upstream.lih, 'up-lih-bad-phoff.pkg', [[0x20000 + 64 + 32, word(2n ** 64n - 1n)]]),
      'lih-bad-cnt': patched(upstream.lih, 'up-lih-bad-cnt.pkg', [[0x30, word(2n ** 64n - 1n)]]),
    });

    // Seeded mutations of compact variants of the main layouts. Each layout lists the byte
    // ranges the parser actually looks at, so edits are not wasted on padding.
    const compactSdk = (lih) => sdkImage({
      lih, cnt: sdkCnt.bytes, innerOffset: 0x200, selfOffset: 0x400, sdkOffset: 0x1400, cntOffset: 0x2800, sdk: 0x09600001,
    });
    const cntRanges = (cnt, at) => cnt.ranges.map(([start, end]) => [at + start, at + end]);
    const sdkRanges = (segments) => segments.flatMap(([position, part]) => (part === sdkCnt.bytes
      ? cntRanges(sdkCnt, position)
      : [[position, position + Math.min(part.length, 240)]])); // 240: the used part of the SELF header
    const layouts = {
      ps4: [ps4Base.bytes, ps4Base.ranges],
      ps5: [fih(ps5Base.bytes, { cntOffset: 0x200 }), [[0, 0x80], ...cntRanges(ps5Base, 0x200)]],
      'sdk-fih': [flatten(compactSdk(false)), sdkRanges(compactSdk(false))],
      'sdk-lih': [flatten(compactSdk(true)), sdkRanges(compactSdk(true))],
      multipart: [
        Buffer.concat([multipartHeader(multipartFields), PNG]),
        [[0, 56], [312, 328], [344, 360], [600, 640], [680, 752], [4096, 4096 + PNG.length]],
      ],
    };
    const mutantDir = path.basename(fs.mkdtempSync(path.join(tmp, 'mutants-')));
    mutants = [];
    for (const [layout, [bytes, ranges]] of Object.entries(layouts)) {
      const random = prng(0x504b47 + layout.length);
      mutants.push({ layout, pristine: true, file: write(path.join(mutantDir, `${layout}.pkg`), bytes) });
      for (let index = 0; index < MUTANTS_PER_LAYOUT; index++) {
        const file = write(path.join(mutantDir, `${layout}-${index}.pkg`), mutate(bytes, ranges, random));
        mutants.push({ layout, pristine: false, file });
      }
    }

    const everything = [...Object.values(files), ...Object.values(upstream), ...mutants.map((mutant) => mutant.file)];
    const lines = execFileSync(dump, everything, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim().split('\n');
    assert.equal(lines.length, everything.length);
    native = new Map(lines.map((line, index) => [everything[index], JSON.parse(line)]));
  });

  it('agrees on every fixture of this file', () => {
    for (const file of Object.values(files)) assertSame(file);
  });

  it("agrees on the fixtures of upstream's own tests, with upstream's expectations", () => {
    const parsed = {};
    for (const [name, file] of Object.entries(upstream)) {
      const record = assertSame(file);
      parsed[name] = record.status === 0 ? sync.parse(file) : null;
    }
    const pick = (name, ...keys) => keys.map((key) => parsed[name][key]);

    // tests/test_pkg_parser.c
    assert.deepEqual(pick('nv', 'title_id', 'title_name', 'app_version', 'has_icon', 'pkg_type'),
      ['PPSA90011', 'NebulaView', 'v6.00', true, 'base']);
    assert.deepEqual(pick('wc', 'title_id', 'title_name', 'app_version', 'has_icon', 'pkg_type', 'icon_size'),
      ['PPSA90012', 'WaveCast', 'v1.03', true, 'base', 1072]);
    assert.equal(sync.readIcon(upstream.wc, parsed.wc).length, 1072);
    assert.deepEqual(pick('wc_dlc_variant-type', 'pkg_type'), ['dlc']);
    assert.deepEqual(pick('bq_base', 'title_id', 'title_name', 'app_version', 'pkg_type', 'category'),
      ['CUSA90002', 'BounceQuest', 'v01.00', 'base', 'gd']);
    assert.deepEqual(pick('bq_base-type1', 'pkg_type', 'category'), ['base', 'gd']);
    assert.deepEqual(pick('bq_upd', 'title_id', 'app_version', 'pkg_type', 'category'), ['CUSA90002', 'v01.06', 'update', 'gp']);
    assert.deepEqual(pick('ab_bonus', 'title_id', 'title_name', 'pkg_type', 'category'),
      ['CUSA90003', 'Aerobeat: Bonus Tracks', 'dlc', 'ac']);
    assert.deepEqual(pick('ab_sunset', 'title_name', 'pkg_type'), ['Aerobeat: Sunset Pack', 'dlc']);
    assert.deepEqual(pick('multipart-update', 'is_multipart', 'pkg_type'), [true, 'update']);
    assert.deepEqual(pick('multipart-dlc', 'is_multipart', 'pkg_type'), [true, 'dlc']);
    assert.deepEqual(pick('multilang', 'title_name', 'default_language', 'localized_titles'),
      ['English Title', 'en-US', { 'ar-AE': 'Arabic Title', 'en-US': 'English Title', 'pl-PL': 'Polish Title' }]);

    // tests/test_ps5_patch.c
    const sdk = (name) => pick(name, 'pkg_type', 'sdk_version', 'app_version');
    assert.deepEqual(sdk('lih-40000000'), ['update', 0x04000031, 'v7.04']);
    assert.deepEqual(sdk('lih'), ['update', 0x05000033, 'v7.04']);
    for (const flags of ['00100000', '40000000', '41000000', '60000000']) {
      assert.deepEqual(sdk(`fih-${flags}`), ['update', 0x11000040, 'v7.04'], flags);
    }
    assert.deepEqual(sdk('fih'), ['base', 0x04000031, 'v7.04']);
    for (const name of ['lih-encrypted', 'lih-compressed', 'lih-bad-phoff', 'lih-not-bcd']) {
      assert.deepEqual(sdk(name), ['update', 0, 'v7.04'], name);
    }
    assert.equal(parsed['lih-bad-cnt'], null);
    if (upstream['lih-far']) assert.deepEqual(sdk('lih-far'), ['update', 0x05000033, 'v7.04']);
  });

  it(`agrees on ${5 * MUTANTS_PER_LAYOUT} seeded mutations of valid packages`, () => {
    const stats = {}; // layout -> what its mutants did
    for (const { layout, pristine, file } of mutants) {
      const { path: _path, filename: _filename, mtime: _mtime, ...outcome } = assertSame(file);
      if (pristine) {
        // The unmutated layouts must be valid packages, SDK probe included.
        assert.equal(outcome.status, 0, file);
        if (layout.startsWith('sdk')) assert.equal(outcome.sdk_version, String(0x09600001), file);
        continue;
      }
      stats[layout] ??= { parsed: 0, rejected: 0, outcomes: new Set() };
      stats[layout][outcome.status === 0 ? 'parsed' : 'rejected']++;
      stats[layout].outcomes.add(JSON.stringify(outcome));
    }
    // The corpus proves little unless every layout is both accepted and rejected, in many ways.
    assert.equal(Object.keys(stats).length, 5);
    for (const [layout, { parsed, rejected, outcomes }] of Object.entries(stats)) {
      assert.ok(parsed >= 15 && rejected >= 15 && outcomes.size >= 50,
        `${layout}: ${parsed} parsed, ${rejected} rejected, ${outcomes.size} distinct outcomes`);
    }
  });
});
