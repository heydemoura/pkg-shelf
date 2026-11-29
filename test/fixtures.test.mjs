// SPDX-License-Identifier: GPL-3.0-or-later
// tools/make-fixtures.mjs: the packages it writes must be accepted and
// classified by the unmodified PKG Manager parser (native oracle, when a C
// compiler and an upstream checkout are available), and the demo library must
// have the promised shape.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { buildPkg, writeDemoLibrary, catalogueSeed, makeContentId, DEMO_CATALOGUE } from '../tools/make-fixtures.mjs';
import { renderCover, encodePng, ART } from '../tools/lib/cover-art.mjs';
import { parsePkgPrefix } from '../tools/lib/pkg-header.mjs';
import { buildOracle, runOracle } from '../tools/lib/oracle.mjs';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
let tmp;
let sparse;
let small;
let oracle;
let prepared;

/**
 * The demo libraries, built once and only when a test needs them (a filtered
 * run must not write 360 MiB for nothing). The directory is removed when the
 * process exits, whether or not the test runner got to its hooks.
 */
function prepare() {
  prepared ??= (async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-shelf-fixtures-'));
    process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
    sparse = await writeDemoLibrary(path.join(tmp, 'library'));
    small = await writeDemoLibrary(path.join(tmp, 'small'), { small: true });
    oracle = buildOracle();
  })();
  return prepared;
}

after(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function readAt(file, offset, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const got = fs.readSync(fd, buffer, 0, length, offset);
    return buffer.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(MiB);
    for (let n = fs.readSync(fd, buffer, 0, MiB, null); n > 0; n = fs.readSync(fd, buffer, 0, MiB, null)) hash.update(buffer.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** Structural PNG check: signature, chunk CRCs, IHDR and the size of the decoded image data. */
function inspectPng(png) {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    assert.equal(png.readUInt32BE(at + 8 + length), zlib.crc32(png.subarray(at + 4, at + 8 + length)) >>> 0, `CRC of ${type}`);
    chunks.push({ type, data });
    at += 12 + length;
  }
  assert.equal(chunks[0].type, 'IHDR');
  assert.equal(chunks.at(-1).type, 'IEND');
  const header = chunks[0].data;
  const info = { width: header.readUInt32BE(0), height: header.readUInt32BE(4), depth: header[8], colour: header[9] };
  const raw = zlib.inflateSync(Buffer.concat(chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data)));
  assert.equal(raw.length, (info.width * 3 + 1) * info.height);
  return info;
}

/** What the upstream parser reported, reduced to the fields a fixture promises. */
function pick(parsed, expected) {
  return Object.fromEntries(Object.keys(expected).map((key) => [key, parsed[key]]));
}

/** The CNT metadata block of a fixture, wherever it lives, parsed by the JS port. */
function parseCnt(entry) {
  const length = Math.min(entry.size - entry.cntOffset, 0x2b00 + 64 * 1024 + entry.iconSize);
  return parsePkgPrefix(readAt(entry.path, entry.cntOffset, length), entry.size);
}

test('cover art: valid 512x512 PNGs, deterministic and distinct per title', async () => {
  await prepare();
  // One cover per game of the catalogue (already rendered for the library above).
  const seen = new Set();
  for (const game of DEMO_CATALOGUE) {
    assert.ok(ART[game.art], `${game.title} names a scene`);
    const png = renderCover({ title: game.title, art: game.art, seed: game.title });
    assert.deepEqual(inspectPng(png), { width: 512, height: 512, depth: 8, colour: 2 });
    assert.ok(png.length > 20 * 1024 && png.length < 1024 * 1024, `${game.title}: ${png.length} bytes`);
    seen.add(crypto.createHash('sha256').update(png).digest('hex'));
  }
  assert.equal(seen.size, DEMO_CATALOGUE.length);
  assert.equal(new Set(DEMO_CATALOGUE.map((game) => game.art)).size, Object.keys(ART).length, 'every scene is used exactly once');
  const first = renderCover({ title: 'Hollow Tides', art: 'tides' });
  const second = renderCover({ title: 'Hollow Tides', art: 'tides', cache: false });
  assert.ok(first.equals(second), 'same spec, same bytes');
  assert.ok(!first.equals(renderCover({ title: 'Hollow Tides', art: 'tides', addOn: 1 })), 'add-on art differs from its game');
  // The encoder round-trips arbitrary pixels.
  const pixels = crypto.randomBytes(7 * 5 * 3);
  const tiny = encodePng(7, 5, pixels);
  assert.deepEqual(inspectPng(tiny), { width: 7, height: 5, depth: 8, colour: 2 });
});

test('demo library: layout, names and catalogue metadata', async () => {
  await prepare();
  assert.equal(sparse.length, 27);
  assert.equal(sparse.length, DEMO_CATALOGUE.reduce((sum, game) => sum + game.packages.length, 0));
  const rel = sparse.map((entry) => entry.relPath);
  assert.ok(rel.includes('PS5/Neon Drift Afterburn/Neon Drift Afterburn [PPSA10001] [BASE] v01.000.000.pkg'));
  assert.ok(rel.includes('PS5/Neon Drift Afterburn/Neon Drift Afterburn [PPSA10001] [UPDATE] v01.040.000.pkg'));
  assert.ok(rel.includes('PS5/Neon Drift Afterburn/DLC/Midnight Circuit Pack [PPSA10001] [DLC] v01.000.000.pkg'));
  assert.ok(rel.includes('PS5/Lumen & The Lantern Thief/Lumen & The Lantern Thief [PPSA10006] [BASE] v01.000.000.pkg'));
  assert.ok(rel.includes("PS4/Rustbound Outlaws/DLC/Dead Man's Ledger [CUSA20001] [DLC] v01.00.pkg"));
  assert.ok(rel.includes('PS4/Rustbound Outlaws/Rustbound Outlaws [CUSA20001] [UPDATE] v01.07.pkg'));
  assert.ok(rel.includes('Homebrew/Shelf Companion [PKGS00001] [BASE] v01.000.000.pkg'));
  assert.equal(new Set(rel).size, rel.length);

  for (const entry of sparse) {
    assert.ok(fs.existsSync(entry.path), entry.relPath);
    assert.equal(entry.path, path.join(tmp, 'library', entry.relPath));
    assert.equal(fs.statSync(entry.path).size, entry.size);
    assert.match(entry.contentId, /^UP9000-[A-Z0-9]{9}_00-[A-Z0-9]{16}$/);
    assert.equal(entry.contentId.length, 36);
    assert.ok(entry.contentId.includes(entry.titleId));
    assert.equal(entry.relPath.includes(`${path.sep}DLC${path.sep}`), entry.kind === 'dlc');
    assert.ok(entry.relPath.startsWith(entry.titleId.startsWith('CUSA') ? 'PS4' : entry.titleId.startsWith('PPSA') ? 'PS5' : 'Homebrew'));
    assert.equal(entry.platform, entry.titleId.startsWith('CUSA') ? 'ps4' : 'ps5');
    assert.ok(entry.size % MiB !== 0, 'sizes leave a short final segment');
    assert.ok(Math.abs(entry.size - entry.nominalSize) < 48 * 1024, 'within display rounding of the nominal size');
    assert.ok(entry.iconSize > 0);
  }
  const dlc = sparse.filter((entry) => entry.kind === 'dlc');
  assert.equal(dlc.length, 10);
  assert.equal(new Set(dlc.map((entry) => entry.contentId)).size, dlc.length, 'DLC content ids are unique');
  const base = sparse.find((entry) => entry.titleId === 'PPSA10001' && entry.kind === 'base');
  const update = sparse.find((entry) => entry.titleId === 'PPSA10001' && entry.kind === 'update');
  assert.equal(base.contentId, update.contentId, 'an update carries the content id of its game');
  assert.equal(base.contentId, makeContentId('PPSA10001', 'Neon Drift: Afterburn'));
  assert.equal(base.size, Math.round(41.2 * GiB) + (base.size - base.nominalSize));
  assert.equal(base.label, '41.2 GB');
  assert.deepEqual([base.sdk, base.sdkTarget, base.appVersion], [0x09000001, '9.xx', 'v1.00']);
  assert.deepEqual([update.appVersion, update.sdkTarget], ['v1.40', '9.xx']);
  assert.equal(sparse.find((entry) => entry.titleId === 'PPSA10003' && entry.kind === 'base').sdkTarget, '10.xx');
  assert.equal(sparse.find((entry) => entry.titleId === 'PPSA10003' && entry.kind === 'update').appVersion, 'v1.105');
  assert.deepEqual(sparse.filter((entry) => entry.titleId === 'PPSA10007').map((entry) => entry.kind), ['update'], 'an update whose base is not in the library');
  const lumen = sparse.find((entry) => entry.titleId === 'PPSA10006');
  assert.deepEqual(lumen.localizedTitles, { 'en-US': 'Lumen & The Lantern Thief', 'ja-JP': 'ルーメンとランタン泥棒', 'pt-BR': 'Lumen e o Ladrão de Lanternas' });
  assert.equal(lumen.expected.localized_titles, '{"en-US":"Lumen & The Lantern Thief","ja-JP":"ルーメンとランタン泥棒","pt-BR":"Lumen e o Ladrão de Lanternas"}');
  assert.deepEqual(sparse.filter((entry) => entry.titleId === 'CUSA20001').map((entry) => [entry.kind, entry.appVersion, entry.category]),
    [['base', 'v01.00', 'gd'], ['update', 'v01.07', 'gp'], ['dlc', 'v01.00', 'ac']]);
  assert.equal(sparse.filter((entry) => entry.titleId === 'CUSA20003' && entry.kind === 'dlc').length, 4);

  // Updates reuse their game's cover; add-ons have their own.
  const icon = (entry) => crypto.createHash('sha256').update(readAt(entry.path, entry.iconOffset, entry.iconSize)).digest('hex');
  assert.equal(icon(base), icon(update));
  assert.notEqual(icon(base), icon(dlc[0]));
  assert.deepEqual(inspectPng(readAt(base.path, base.iconOffset, base.iconSize)), { width: 512, height: 512, depth: 8, colour: 2 });

  const seed = catalogueSeed(sparse.filter((entry) => entry.titleId === 'PPSA10001' || entry.titleId === 'CUSA20002'));
  assert.deepEqual(seed.installed, { PPSA10001: 'v1.40', CUSA20002: 'v01.00' });
  assert.deepEqual(seed.installedDlc, ['UP9000-PPSA10001_00-MIDNIGHTCIRCUITP', 'UP9000-PPSA10001_00-CHROMELEGENDSPAC']);
});

test('sparse fixtures declare hundreds of gigabytes and use almost no disk', async () => {
  await prepare();
  const apparent = sparse.reduce((sum, entry) => sum + entry.size, 0);
  const onDisk = sparse.reduce((sum, entry) => sum + fs.statSync(entry.path).blocks * 512, 0);
  assert.ok(apparent > 300 * GiB, `apparent ${apparent}`);
  assert.ok(onDisk < 64 * MiB, `on disk ${onDisk}`);
  const largest = sparse.reduce((a, b) => (a.size > b.size ? a : b));
  assert.equal(largest.titleId, 'PPSA10003');
  assert.ok(largest.cntOffset > 80 * GiB, 'PS5 metadata sits at the end of the file, beyond 32-bit offsets');
  assert.equal(readAt(largest.path, largest.cntOffset, 4).toString('latin1'), '\x7fCNT');
  assert.equal(readAt(largest.path, 0, 4).toString('latin1'), '\x7fFIH');
  assert.equal(readAt(largest.path, 0x58, 8).readBigUInt64LE(), BigInt(largest.cntOffset));
});

test('small fixtures: 2-24 MiB of deterministic bytes with a matching hash', async () => {
  await prepare();
  assert.deepEqual(small.map((entry) => entry.relPath), sparse.map((entry) => entry.relPath));
  for (const [i, entry] of small.entries()) {
    assert.ok(entry.size >= 2 * MiB && entry.size < 24 * MiB + 64 * 1024, `${entry.fileName}: ${entry.size}`);
    assert.ok(entry.size % MiB !== 0);
    assert.equal(fs.statSync(entry.path).size, entry.size);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    for (const key of ['titleId', 'contentId', 'kind', 'version', 'appVersion', 'title', 'category', 'sdk']) assert.deepEqual(entry[key], sparse[i][key], key);
  }
  for (const entry of [small[0], small[10], small[16], small[26]]) assert.equal(sha256File(entry.path), entry.sha256, entry.fileName);
  assert.ok(small.find((e) => e.titleId === 'PPSA10003' && e.kind === 'base').size > small.find((e) => e.titleId === 'PKGS00001').size * 10);
  // The body really is noise, not zeros.
  assert.ok(new Set(readAt(small[0].path, 5 * MiB, 4096)).size > 200);

  const options = { titleId: 'PPSA10004', title: 'Starfall Cartographer', size: 3 * MiB + 17, fill: 'random' };
  const one = await buildPkg({ ...options, path: path.join(tmp, 'det-1.pkg') });
  const two = await buildPkg({ ...options, path: path.join(tmp, 'det-2.pkg') });
  const three = await buildPkg({ ...options, path: path.join(tmp, 'det-3.pkg'), seed: 'something else' });
  assert.equal(one.sha256, two.sha256, 'same options, same bytes');
  assert.equal(one.sha256, sha256File(one.path));
  assert.notEqual(one.sha256, three.sha256);
});

test('the upstream parser reads every demo fixture exactly as catalogued', async (t) => {
  await prepare();
  if (oracle.skip) return t.skip(oracle.skip);
  for (const library of [sparse, small]) {
    const parsed = runOracle(oracle.bin, library.map((entry) => entry.path));
    assert.equal(parsed.length, library.length);
    for (const [i, entry] of library.entries()) {
      assert.equal(parsed[i].rc, 0, entry.fileName);
      assert.deepEqual(pick(parsed[i], entry.expected), entry.expected, entry.fileName);
      const icon = readAt(entry.path, parsed[i].icon_offset, parsed[i].icon_size);
      assert.equal(icon.length, entry.iconSize);
      assert.deepEqual(inspectPng(icon), { width: 512, height: 512, depth: 8, colour: 2 }, `icon of ${entry.fileName}`);
    }
    // Spot checks in the parser's own vocabulary.
    const by = (titleId, kind, title) => parsed[library.findIndex((entry) => entry.titleId === titleId && entry.kind === kind && (!title || entry.title === title))];
    assert.deepEqual(pick(by('PPSA10001', 'base'), { pkg_type: 0, app_version: 0, sdk_version: 0, category: 0, title_name: 0 }),
      { pkg_type: 'base', app_version: 'v1.00', sdk_version: 0x09000001, category: '', title_name: 'Neon Drift: Afterburn' });
    assert.deepEqual(pick(by('PPSA10003', 'update'), { pkg_type: 0, app_version: 0, sdk_version: 0 }), { pkg_type: 'update', app_version: 'v1.105', sdk_version: 0x10000001 });
    assert.deepEqual(pick(by('PPSA10003', 'dlc', 'The Sunken Court'), { pkg_type: 0, title_id: 0, title_name: 0, content_id: 0, sdk_version: 0 }),
      { pkg_type: 'dlc', title_id: 'PPSA10003', title_name: 'The Sunken Court', content_id: 'UP9000-PPSA10003_00-THESUNKENCOURT00', sdk_version: 0 });
    assert.deepEqual(pick(by('CUSA20001', 'update'), { pkg_type: 0, app_version: 0, category: 0 }), { pkg_type: 'update', app_version: 'v01.07', category: 'gp' });
    assert.deepEqual(pick(by('CUSA20003', 'dlc', 'Boss Rush Mode'), { pkg_type: 0, category: 0, title_name: 0 }), { pkg_type: 'dlc', category: 'ac', title_name: 'Boss Rush Mode' });
    assert.deepEqual(pick(by('PKGS00001', 'base'), { pkg_type: 0, title_name: 0, sdk_version: 0 }), { pkg_type: 'base', title_name: 'Shelf Companion', sdk_version: 0 });
    assert.equal(by('PPSA10006', 'base').default_language, 'en-US');
  }
  return undefined;
});

test('buildPkg variants: layouts, localisation, icons and validation', async (t) => {
  await prepare();
  const dir = path.join(tmp, 'variants');
  const tinyIcon = encodePng(4, 4, crypto.randomBytes(48));
  const built = [
    await buildPkg({ path: path.join(dir, 'head.pkg'), titleId: 'PPSA30001', title: 'Head Layout', sdk: 0x07000001, layout: 'head', version: '02.005.000' }),
    await buildPkg({ path: path.join(dir, 'head-dlc.pkg'), titleId: 'PPSA30001', title: 'Head Add-on "Deluxe"', kind: 'dlc', layout: 'head', icon: tinyIcon }),
    await buildPkg({ path: path.join(dir, 'head-update.pkg'), titleId: 'PPSA30001', title: 'Head Layout', kind: 'update', layout: 'head', version: '02.010.003', icon: false }),
    await buildPkg({ path: path.join(dir, 'tail-big.pkg'), titleId: 'PPSA30002', title: 'Beyond Four Gigabytes', size: 5 * GiB + 123, sdk: 0x11000040 }),
    await buildPkg({ path: path.join(dir, 'ps4-loc.pkg'), titleId: 'CUSA30003', title: 'Localised Four', localizedTitles: { 'ja-JP': '四', 'pt-BR': 'Quatro' }, version: '03.21' }),
    await buildPkg({ path: path.join(dir, 'ps4-in-ps5-clothes.pkg'), titleId: 'TEST30004', platform: 'ps4', kind: 'dlc', title: 'Odd Id Add-on', icon: tinyIcon }),
    await buildPkg({ path: path.join(dir, 'ps5-category.pkg'), titleId: 'PPSA30005', title: 'Explicit Category', category: 'gd', icon: tinyIcon }),
  ];
  const [head, headDlc, headUpdate, big, ps4, odd, withCategory] = built;
  assert.equal(head.cntOffset, 0x20000);
  assert.equal(head.size % 0x10000, 0);
  assert.ok(head.size - (head.iconOffset + head.iconSize) < 0x11000, 'the default size is just large enough for the metadata');
  assert.equal(headUpdate.size, 0x30000);
  assert.equal(headUpdate.iconSize, 0);
  assert.equal(headUpdate.expected.has_icon, 0);
  assert.equal(headUpdate.appVersion, 'v2.10.3');
  assert.equal(big.size, 5 * GiB + 123);
  assert.ok(big.cntOffset > 4 * GiB);
  assert.ok(fs.statSync(big.path).blocks * 512 < 4 * MiB);
  assert.equal(ps4.expected.localized_titles, '{"ja-JP":"四","pt-BR":"Quatro"}');
  assert.equal(ps4.expected.default_language, 'en-US');
  assert.equal(withCategory.expected.category, 'gd');
  assert.equal(headDlc.iconSize, tinyIcon.length);
  assert.ok(readAt(headDlc.path, headDlc.iconOffset, headDlc.iconSize).equals(tinyIcon));

  // With the CNT at 0x20000 a console can read the metadata from segment 0.
  for (const entry of [head, headDlc, headUpdate]) {
    const view = parsePkgPrefix(readAt(entry.path, 0, MiB), entry.size);
    assert.equal(view.ok, true);
    assert.deepEqual([view.title_id, view.pkg_type, view.app_version, view.content_id], [entry.titleId, entry.kind, entry.appVersion, entry.contentId]);
  }
  assert.equal(parsePkgPrefix(readAt(big.path, 0, MiB), big.size).ok, false);

  await assert.rejects(buildPkg({ path: path.join(dir, 'x.pkg'), titleId: 'PPSA30001', size: 1000 }), /too small/);
  await assert.rejects(buildPkg({ path: path.join(dir, 'x.pkg'), titleId: 'ppsa1' }), /titleId/);
  await assert.rejects(buildPkg({ path: path.join(dir, 'x.pkg'), titleId: 'PPSA30001', contentId: 'nope' }), /content id/);
  await assert.rejects(buildPkg({ path: path.join(dir, 'x.pkg'), titleId: 'PPSA30001', icon: Buffer.from('not a png at all') }), /not a PNG/);
  await assert.rejects(buildPkg({ path: path.join(dir, 'x.pkg'), titleId: 'PPSA30001', kind: 'patch' }), /kind/);
  await assert.rejects(buildPkg({ titleId: 'PPSA30001' }), /path/);

  if (oracle.skip) return t.diagnostic(`oracle skipped: ${oracle.skip}`);
  const parsed = runOracle(oracle.bin, built.map((entry) => entry.path));
  for (const [i, entry] of built.entries()) {
    assert.equal(parsed[i].rc, 0, entry.fileName);
    assert.deepEqual(pick(parsed[i], entry.expected), entry.expected, entry.fileName);
  }
  assert.equal(parsed[0].sdk_version, 0x07000001);
  assert.equal(parsed[1].title_name, 'Head Add-on "Deluxe"');
  assert.equal(parsed[3].sdk_version, 0x11000040);
  assert.equal(parsed[5].pkg_type, 'dlc');
  return undefined;
});

test('the mock console parses segment 0 like pkg_parser_parse_mem, and CNT blocks like the file parser', async (t) => {
  await prepare();
  // Without the oracle this still checks the JS port against the catalogue.
  for (const entry of [...sparse, ...small]) {
    const cnt = parseCnt(entry);
    assert.equal(cnt.ok, true, entry.fileName);
    assert.deepEqual([cnt.title_id, cnt.content_id, cnt.pkg_type, cnt.app_version, cnt.category],
      [entry.titleId, entry.contentId, entry.kind, entry.appVersion, entry.category], entry.fileName);
    const prefix = parsePkgPrefix(readAt(entry.path, 0, MiB), entry.size);
    assert.equal(prefix.ok, entry.platform === 'ps4', `${entry.fileName}: PS4 metadata is in segment 0, PS5 metadata is not`);
    if (prefix.ok) assert.equal(prefix.title_name, entry.title);
  }
  if (oracle.skip) return t.diagnostic(`oracle skipped: ${oracle.skip}`);
  for (const library of [sparse, small]) {
    const parsed = runOracle(oracle.bin, library.map((entry) => entry.path));
    for (const [i, entry] of library.entries()) {
      const js = parsePkgPrefix(readAt(entry.path, 0, MiB), entry.size);
      const c = parsed[i].mem;
      assert.equal(js.ok, c.rc === 0, entry.fileName);
      if (js.ok) {
        assert.deepEqual([js.title_id, js.title_name, js.content_id, js.app_version, js.pkg_type, js.category],
          [c.title_id, c.title_name, c.content_id, c.app_version, c.pkg_type, c.category], entry.fileName);
      } else {
        assert.equal(js.stage, c.stage, entry.fileName);
      }
    }
  }
  return undefined;
});

test('cover overrides: <TITLE_ID>.png and <content_id>.png replace the generated art', async () => {
  await prepare();
  const icons = path.join(tmp, 'icons');
  fs.mkdirSync(icons);
  const gameArt = encodePng(8, 8, crypto.randomBytes(192));
  const dlcArt = encodePng(6, 6, crypto.randomBytes(108));
  const dlcId = 'UP9000-PPSA10001_00-MIDNIGHTCIRCUITP';
  fs.writeFileSync(path.join(icons, 'PPSA10001.png'), gameArt);
  fs.writeFileSync(path.join(icons, `${dlcId}.png`), dlcArt);
  const library = await writeDemoLibrary(path.join(tmp, 'with-icons'), { icons });
  const embedded = (entry) => readAt(entry.path, entry.iconOffset, entry.iconSize);
  for (const entry of library.filter((item) => item.titleId === 'PPSA10001' && item.kind !== 'dlc')) assert.ok(embedded(entry).equals(gameArt), entry.fileName);
  assert.ok(embedded(library.find((entry) => entry.contentId === dlcId)).equals(dlcArt));
  const other = library.find((entry) => entry.title === 'Chrome Legends Pack');
  assert.deepEqual(inspectPng(embedded(other)), { width: 512, height: 512, depth: 8, colour: 2 }, 'everything else keeps its generated cover');
});
