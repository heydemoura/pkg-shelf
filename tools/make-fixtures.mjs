#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Fixture PKG generator for PKG Shelf.
//
// Builds synthetic PS4 / PS5 packages that itsPLK's PKG Manager parser
// (src/pkg_parser.c, commit 914311f) accepts and classifies as base, update
// or DLC, without containing a single byte of a real game:
//
//   PS4   "\x7fCNT" at offset 0, entry table, string table (0x0200),
//         param.sfo (0x1000) and icon0.png (0x1200).
//   PS5   "\x7fFIH" container. Like real packages, the image comes first and
//         the CNT metadata (param.json 0x2000, icon0.png) sits at the END of
//         the file; its offset is stored at 0x58. An optional fake main SELF
//         carries an SDK version for the parser's SDK probe.
//
// Files are sparse by default (a 87 GB fixture takes a few hundred KiB on
// disk); `fill: 'random'` writes deterministic pseudo-random bytes instead so
// a transfer can be verified by hash.
//
// Module:  buildPkg(options), writeDemoLibrary(dir, { small, icons }),
//          DEMO_CATALOGUE, catalogueSeed(entries)
// CLI:     node tools/make-fixtures.mjs --out <dir> [--small] [--icons <dir>]

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { renderCover } from './lib/cover-art.mjs';
import { jsonVersion } from './lib/pkg-header.mjs';

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TABLE_OFFSET = 0x2a80; // where real packages keep their entry table
const PS5_IMAGE_OFFSET = 0x10000;
const PS5_HEAD_CNT_OFFSET = 0x20000;
const SELF_PARAM_OFFSET = 0x4000; // process parameters, relative to the SELF

// param.sfo TITLE_xx slots (pkg_parser.c: s_sfo_lang_map)
const SFO_LANGUAGES = ['ja-JP', 'en-US', 'fr-FR', 'es-ES', 'de-DE', 'it-IT', 'nl-NL', 'pt-PT', 'ru-RU', 'ko-KR', 'zh-Hant', 'zh-Hans',
  'fi-FI', 'sv-SE', 'da-DK', 'no-NO', 'pl-PL', 'pt-BR', 'en-GB', 'tr-TR', 'es-419', 'ar-AE', 'fr-CA', 'cs-CZ', 'hu-HU', 'el-GR',
  'ro-RO', 'th-TH', 'vi-VN', 'id-ID'];

const alignUp = (value, to) => Math.ceil(value / to) * to;
const alignDown = (value, to) => Math.floor(value / to) * to;

function hash32(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** "UP9000-<TITLEID>_00-<16 uppercase alphanumerics>" derived from a label. */
export function makeContentId(titleId, label) {
  const slug = String(label).normalize('NFD').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return `UP9000-${titleId}_00-${(slug + '0'.repeat(16)).slice(0, 16)}`;
}

/** Characters that are awkward or illegal in file names are dropped; the rest stays as written. */
export function safeName(text) {
  return String(text).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim();
}

export function sdkTarget(sdk) {
  const major = (sdk >>> 24) & 0xff;
  const tens = major >> 4;
  const ones = major & 15;
  return major && tens <= 9 && ones <= 9 ? `${tens * 10 + ones}.xx` : '';
}

// ───────────────────────── metadata payloads ─────────────────────────

/** param.sfo with string entries, sorted by key like the real thing. */
function buildSfo(fields) {
  const keys = Object.keys(fields).sort();
  const limits = { TITLE: 128, TITLE_ID: 12, CONTENT_ID: 48, CATEGORY: 4, APP_VER: 8, VERSION: 8 };
  let keyTable = Buffer.alloc(0);
  const index = [];
  const data = [];
  let dataOffset = 0;
  for (const key of keys) {
    const value = Buffer.from(`${fields[key]}\0`, 'utf8');
    const max = alignUp(Math.max(value.length, limits[key] ?? (key.startsWith('TITLE_') ? 128 : value.length)), 4);
    index.push({ keyOffset: keyTable.length, length: value.length, max, dataOffset });
    keyTable = Buffer.concat([keyTable, Buffer.from(`${key}\0`, 'latin1')]);
    const padded = Buffer.alloc(max);
    value.copy(padded);
    data.push(padded);
    dataOffset += max;
  }
  const keyStart = 20 + keys.length * 16;
  const dataStart = alignUp(keyStart + keyTable.length, 4);
  const out = Buffer.alloc(dataStart + dataOffset);
  out.write('\0PSF', 0, 'latin1');
  out.writeUInt32LE(0x00000101, 4);
  out.writeUInt32LE(keyStart, 8);
  out.writeUInt32LE(dataStart, 12);
  out.writeUInt32LE(keys.length, 16);
  index.forEach((entry, i) => {
    const at = 20 + i * 16;
    out.writeUInt16LE(entry.keyOffset, at);
    out.writeUInt16LE(0x0204, at + 2); // UTF-8, NUL-terminated
    out.writeUInt32LE(entry.length, at + 4);
    out.writeUInt32LE(entry.max, at + 8);
    out.writeUInt32LE(entry.dataOffset, at + 12);
  });
  keyTable.copy(out, keyStart);
  Buffer.concat(data).copy(out, dataStart);
  return out;
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  return value;
}

/** param.json shaped like the ones PS5 tools emit (sorted keys, two-space indent). */
function buildParamJson(spec) {
  const localized = { defaultLanguage: spec.defaultLanguage };
  for (const [language, title] of Object.entries(spec.titles)) localized[language] = { titleName: title };
  const sdkHex = (spec.sdk >>> 0).toString(16).padStart(8, '0');
  const json = {
    contentId: spec.contentId,
    contentVersion: spec.version,
    localizedParameters: localized,
    masterVersion: '01.00',
    requiredSystemSoftwareVersion: spec.sdk ? `0x${sdkHex.slice(0, 2)}00000000000000` : '0x0000000000000000',
    titleId: spec.titleId,
    versionFileUri: '',
  };
  if (spec.kind !== 'dlc') {
    // The fields that tell the parser "this is an application", not add-on content.
    Object.assign(json, {
      ageLevel: { default: 0 },
      applicationCategoryType: spec.homebrew ? 65536 : 0,
      applicationDrmType: spec.homebrew ? 'free' : 'standard',
      attribute: 0,
      attribute2: 0,
      attribute3: 4,
      conceptId: spec.titleId.replace(/\D/g, '').slice(-5).padStart(5, '0'),
      contentBadgeType: spec.homebrew ? 1 : 0,
      downloadDataSize: 0,
      pubtools: { creationDate: '2026-01-01 00:00:00', loudnessSnd0: '-24.00', toolVersion: '4.50' },
      sdkVersion: spec.sdk ? `0x${sdkHex}00000000` : '0x0000000000000000',
    });
  }
  if (spec.category) json.category = spec.category;
  return Buffer.from(`${JSON.stringify(sortKeys(json), null, 2)}\n`, 'utf8');
}

/** The parser's own rendering of localised titles: {"en-US":"...","ja-JP":"..."}. */
function localizedTitlesString(titles) {
  const parts = Object.entries(titles).map(([language, title]) => `"${language}":"${title.replace(/(["\\])/g, '\\$1')}"`);
  return parts.length ? `{${parts.join(',')}}` : '';
}

/**
 * Minimal uncompressed main SELF: one segment, an ELF header with a LOAD and a
 * PT_SCE_PROCPARAM program header, and process parameters holding the SDK
 * version. This is exactly what pkg_parser_read_sdk() walks.
 */
function buildFakeSelf(sdk) {
  const self = Buffer.alloc(0x100);
  const segmentOffset = SELF_PARAM_OFFSET - 0x20;
  self.writeUInt32LE(0xeef51454, 0);
  self.writeBigUInt64LE(BigInt(segmentOffset + 0x1000), 0x10); // SELF size
  self.writeUInt16LE(1, 0x18); // segments
  self.writeBigUInt64LE(0x804n, 0x20); // segment 0: plain, maps program header 0
  self.writeBigUInt64LE(BigInt(segmentOffset), 0x28);
  self.writeBigUInt64LE(0x1000n, 0x30);
  self.writeBigUInt64LE(0x1000n, 0x38);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(self, 0x40); // ELF64, little endian
  self.writeUInt16LE(62, 0x40 + 18); // x86-64
  self.writeBigUInt64LE(64n, 0x40 + 32); // e_phoff
  self.writeUInt16LE(56, 0x40 + 54); // e_phentsize
  self.writeUInt16LE(2, 0x40 + 56); // e_phnum
  self.writeUInt32LE(1, 0x80); // PT_LOAD
  self.writeBigUInt64LE(0x1000n, 0x80 + 8);
  self.writeBigUInt64LE(0x1000n, 0x80 + 32);
  self.writeUInt32LE(0x61000001, 0xb8); // PT_SCE_PROCPARAM
  self.writeBigUInt64LE(0x1020n, 0xb8 + 8);
  self.writeBigUInt64LE(32n, 0xb8 + 32);
  const param = Buffer.alloc(32);
  param.writeBigUInt64LE(32n, 0);
  param.writeUInt32LE(0x4942524f, 8); // "ORBI"
  param.writeUInt32LE(sdk >>> 0, 20);
  return { self, param };
}

/** CNT header + entry table + entry data, positioned relative to the CNT start. */
function buildCnt({ cntType, contentFlags, contentType, contentId, entries, packageSize }) {
  const names = [];
  let nameOffset = 1; // offset 0 is the empty name
  const blobs = [];
  const placed = entries.map((entry) => {
    const name = entry.name ? nameOffset : 0;
    if (entry.name) {
      names.push(entry.name);
      nameOffset += Buffer.byteLength(entry.name) + 1;
    }
    return { ...entry, nameOffset: name };
  });
  const stringTable = Buffer.from(`\0${names.map((name) => `${name}\0`).join('')}`, 'latin1');
  const all = [{ id: 0x0200, data: stringTable, nameOffset: 0 }, ...placed];
  const fullTable = Buffer.alloc(all.length * 32);
  let cursor = alignUp(TABLE_OFFSET + fullTable.length, 0x10);
  const offsets = {};
  all.forEach((entry, i) => {
    const at = i * 32;
    fullTable.writeUInt32BE(entry.id, at);
    fullTable.writeUInt32BE(entry.nameOffset, at + 4);
    fullTable.writeUInt32BE(cursor, at + 16);
    fullTable.writeUInt32BE(entry.data.length, at + 20);
    blobs.push({ offset: cursor, data: entry.data });
    offsets[entry.id] = cursor;
    cursor = alignUp(cursor + entry.data.length, 0x10);
  });

  const header = Buffer.alloc(0x1000);
  header.write('\x7fCNT', 0, 'latin1');
  header.writeUInt32BE(cntType >>> 0, 0x04);
  header.writeUInt32BE(all.length, 0x0c); // file count
  header.writeUInt32BE(all.length, 0x10); // entry count
  header.writeUInt16BE(all.length, 0x14);
  header.writeUInt16BE(all.length, 0x16);
  header.writeUInt32BE(TABLE_OFFSET, 0x18);
  header.writeUInt32BE(cursor - TABLE_OFFSET, 0x1c);
  header.writeBigUInt64BE(BigInt(alignUp(cursor, 0x1000)), 0x20); // body offset
  header.writeBigUInt64BE(BigInt(Math.max(0, packageSize - alignUp(cursor, 0x1000))), 0x28);
  header.write(contentId, 0x40, 'latin1');
  header.writeUInt32BE(0x0f, 0x70); // DRM type
  header.writeUInt32BE(contentType >>> 0, 0x74);
  header.writeUInt32BE(contentFlags >>> 0, 0x78);
  header.writeBigUInt64BE(BigInt(packageSize), 0x430);

  return {
    regions: [{ offset: 0, data: header }, { offset: TABLE_OFFSET, data: fullTable }, ...blobs],
    size: cursor,
    offsets,
  };
}

// ───────────────────────── file writing ─────────────────────────

async function resolveIcon(icon, spec) {
  if (icon === false) return null;
  let bytes;
  if (Buffer.isBuffer(icon) || icon instanceof Uint8Array) bytes = Buffer.from(icon);
  else if (typeof icon === 'string') bytes = await fs.readFile(icon);
  else bytes = renderCover({ title: spec.title, art: spec.art, seed: spec.artSeed ?? spec.title, addOn: spec.addOn ?? 0 });
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw new TypeError(`buildPkg: icon for ${spec.titleId} is not a PNG`);
  if (bytes.length >= 10 * MiB) throw new RangeError('buildPkg: icons must be smaller than 10 MiB (the parser ignores larger ones)');
  return bytes;
}

/** Deterministic byte stream: AES-128-CTR keystream keyed by the seed. */
function keystream(seed) {
  const digest = crypto.createHash('sha256').update(`pkg-shelf-fixture:${seed}`).digest();
  const cipher = crypto.createCipheriv('aes-128-ctr', digest.subarray(0, 16), digest.subarray(16, 32));
  const zeros = Buffer.alloc(MiB);
  return (length) => cipher.update(length === MiB ? zeros : zeros.subarray(0, length));
}

async function writeFile(filePath, size, regions, fill, seed, wantHash) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const handle = await fs.open(filePath, 'w');
  try {
    if (fill === 'sparse' && !wantHash) {
      for (const region of regions) await handle.write(region.data, 0, region.data.length, region.offset);
      await handle.truncate(size);
      return null;
    }
    // Sequential pass: generated filler with the structures laid over it.
    const sorted = [...regions].sort((a, b) => a.offset - b.offset);
    const next = fill === 'random' ? keystream(seed) : null;
    const hash = crypto.createHash('sha256');
    let first = 0;
    for (let offset = 0; offset < size; offset += MiB) {
      const length = Math.min(MiB, size - offset);
      const block = next ? next(length) : Buffer.alloc(length);
      let touched = Boolean(next);
      while (first < sorted.length && sorted[first].offset + sorted[first].data.length <= offset) first++;
      for (let i = first; i < sorted.length && sorted[i].offset < offset + length; i++) {
        const region = sorted[i];
        const from = Math.max(offset, region.offset);
        const to = Math.min(offset + length, region.offset + region.data.length);
        region.data.copy(block, from - offset, from - region.offset, to - region.offset);
        touched = true;
      }
      hash.update(block);
      if (touched) await handle.write(block, 0, length, offset);
    }
    await handle.truncate(size);
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

// ───────────────────────── buildPkg ─────────────────────────

/**
 * Write one fixture package.
 *
 * @param {object} options
 * @param {string} options.path            output file
 * @param {string} options.titleId         e.g. "PPSA10001" / "CUSA20001"
 * @param {string} [options.title]         display title (for DLC: the add-on's own name)
 * @param {'base'|'update'|'dlc'} [options.kind='base']
 * @param {'ps4'|'ps5'} [options.platform] default: PS4 for CUSA ids, PS5 otherwise
 * @param {string} [options.version]       "01.000.000" (PS5 contentVersion) or "01.00" (PS4 APP_VER)
 * @param {string} [options.contentId]     36 characters; default derived from the title
 * @param {number} [options.size]          declared total file size in bytes
 * @param {'sparse'|'random'} [options.fill='sparse']  random = deterministic bytes and a sha256 in the result
 * @param {string} [options.seed]          seed of the random fill
 * @param {number} [options.sdk]           PS5 only, e.g. 0x09000001: adds a fake main SELF for the SDK badge
 * @param {Record<string,string>} [options.localizedTitles]   extra titles by language tag
 * @param {string} [options.defaultLanguage='en-US']
 * @param {Buffer|string|false} [options.icon]  PNG bytes, a PNG path, false for none; default: generated cover
 * @param {string} [options.art]           scene key of tools/lib/cover-art.mjs for the generated cover
 * @param {'tail'|'head'} [options.layout='tail']  PS5 only: CNT at the end (like real packages) or at 0x20000
 * @param {string} [options.category]      PS4 CATEGORY override; on PS5 adds a "category" key (real ones have none)
 * @param {boolean} [options.hash]         also hash sparse files (reads the whole file size once)
 * @returns {Promise<object>} { path, size, ...metadata, expected: fields as the upstream parser reports them }
 */
export async function buildPkg(options) {
  const o = options || {};
  if (!o.path) throw new TypeError('buildPkg: "path" is required');
  if (!o.titleId || !/^[A-Z0-9]{9}$/.test(o.titleId)) throw new TypeError('buildPkg: "titleId" must be 9 uppercase letters/digits, e.g. PPSA10001');
  const kind = o.kind ?? 'base';
  if (!['base', 'update', 'dlc'].includes(kind)) throw new TypeError('buildPkg: "kind" must be base, update or dlc');
  const platform = o.platform ?? (o.titleId.startsWith('CUSA') ? 'ps4' : 'ps5');
  if (platform !== 'ps4' && platform !== 'ps5') throw new TypeError('buildPkg: "platform" must be ps4 or ps5');
  const title = o.title ?? o.titleId;
  const version = o.version ?? (platform === 'ps5' ? '01.000.000' : '01.00');
  const contentId = o.contentId ?? makeContentId(o.titleId, o.gameTitle ?? title);
  if (!/^[A-Z]{2}\d{4}-[A-Z0-9]{9}_\d{2}-[A-Z0-9]{16}$/.test(contentId)) throw new TypeError(`buildPkg: content id "${contentId}" is not of the form UP9000-XXXXXXXXX_00-XXXXXXXXXXXXXXXX`);
  const defaultLanguage = o.defaultLanguage ?? 'en-US';
  const fill = o.fill ?? 'sparse';
  if (fill !== 'sparse' && fill !== 'random') throw new TypeError('buildPkg: "fill" must be sparse or random');
  const sdk = platform === 'ps5' && o.sdk ? o.sdk >>> 0 : 0;
  const layout = o.layout ?? 'tail';
  const icon = await resolveIcon(o.icon, { title, titleId: o.titleId, art: o.art, artSeed: o.artSeed, addOn: o.addOn });

  const entries = [];
  let category;
  let appVersion;
  let localizedTitles = '';
  let reportedLanguage = '';
  if (platform === 'ps4') {
    category = o.category ?? { base: 'gd', update: 'gp', dlc: 'ac' }[kind];
    const fields = { CATEGORY: category, CONTENT_ID: contentId, TITLE: title, TITLE_ID: o.titleId, VERSION: '01.00' };
    if (kind !== 'dlc') fields.APP_VER = version;
    else fields.VERSION = version;
    const localized = {};
    for (const [language, text] of Object.entries(o.localizedTitles || {})) {
      const slot = SFO_LANGUAGES.indexOf(language);
      if (slot < 0) throw new RangeError(`buildPkg: "${language}" has no param.sfo TITLE_xx slot`);
      fields[`TITLE_${String(slot).padStart(2, '0')}`] = text;
      localized[slot] = [language, text];
    }
    entries.push({ id: 0x1000, name: 'param.sfo', data: buildSfo(fields) });
    appVersion = `v${version}`;
    // The parser lists TITLE_xx in key order and then reports en-US as the default.
    const ordered = Object.keys(localized).sort((a, b) => a - b).map((slot) => localized[slot]);
    if (ordered.length) {
      localizedTitles = localizedTitlesString(Object.fromEntries(ordered));
      reportedLanguage = 'en-US';
    }
  } else {
    category = o.category ?? '';
    const titles = sortKeys({ [defaultLanguage]: title, ...(o.localizedTitles || {}) });
    entries.push({ id: 0x2000, name: 'param.json', data: buildParamJson({ titleId: o.titleId, contentId, version, kind, sdk, titles, defaultLanguage, category: o.category, homebrew: Boolean(o.homebrew) }) });
    appVersion = jsonVersion(version);
    localizedTitles = localizedTitlesString(titles);
    reportedLanguage = defaultLanguage;
  }
  if (icon) entries.push({ id: 0x1200, name: 'icon0.png', data: icon });

  // Header words the parser classifies on. PS5 packages of every kind carry a
  // CNT type ending in 01; add-ons are told apart by their param.json alone.
  const cntType = o.cntType ?? (platform === 'ps4' ? 0x83000001 : 0x00020001);
  const contentFlags = o.contentFlags ?? (kind === 'update' ? (platform === 'ps4' ? 0x4a000000 : 0x40000000) : (platform === 'ps4' ? 0x0a000000 : 0));
  const contentType = kind === 'dlc' ? 0x1b : 0x1a;

  const probe = buildCnt({ cntType, contentFlags, contentType, contentId, entries, packageSize: 0 });
  const minimum = platform === 'ps4' ? probe.size : alignUp(PS5_HEAD_CNT_OFFSET + probe.size, 0x1000);
  const size = o.size ?? alignUp(minimum, 0x10000);
  if (!Number.isSafeInteger(size) || size < minimum) throw new RangeError(`buildPkg: size ${o.size} is too small for ${path.basename(o.path)}; its metadata needs ${minimum} bytes`);

  const cnt = buildCnt({ cntType, contentFlags, contentType, contentId, entries, packageSize: size });
  const regions = [];
  let cntOffset = 0;
  if (platform === 'ps5') {
    cntOffset = layout === 'head' ? PS5_HEAD_CNT_OFFSET : alignDown(size - cnt.size, 0x1000);
    const fih = Buffer.alloc(0x1000);
    fih.write('\x7fFIH', 0, 'latin1');
    fih.writeUInt16LE(3, 6);
    fih.writeBigUInt64LE(BigInt(PS5_IMAGE_OFFSET), 0x10); // image start
    fih.writeBigUInt64LE(BigInt(cntOffset), 0x58); // CNT metadata
    regions.push({ offset: 0, data: fih });
    if (sdk) {
      const { self, param } = buildFakeSelf(sdk);
      regions.push({ offset: PS5_IMAGE_OFFSET, data: self }, { offset: PS5_IMAGE_OFFSET + SELF_PARAM_OFFSET, data: param });
    }
  }
  for (const region of cnt.regions) regions.push({ offset: cntOffset + region.offset, data: region.data });

  const seed = o.seed ?? `${contentId}:${kind}:${version}`;
  const sha256 = await writeFile(o.path, size, regions, fill, seed, Boolean(o.hash) || fill === 'random');
  const iconOffset = icon ? cntOffset + cnt.offsets[0x1200] : 0;
  const result = {
    path: o.path, fileName: path.basename(o.path), size, platform, kind, titleId: o.titleId, title, contentId, version, appVersion,
    category, sdk, sdkTarget: sdkTarget(sdk), defaultLanguage: platform === 'ps5' ? defaultLanguage : reportedLanguage,
    localizedTitles: platform === 'ps5' ? { [defaultLanguage]: title, ...(o.localizedTitles || {}) } : { ...(o.localizedTitles || {}) },
    layout: platform === 'ps5' ? layout : 'cnt', cntOffset, iconOffset, iconSize: icon ? icon.length : 0, fill,
    // What pkg_parser_parse() of PKG Manager reports for this file.
    expected: {
      title_id: o.titleId, title_name: title, content_id: contentId, app_version: appVersion, pkg_type: kind, category,
      sdk_version: o.titleId.startsWith('PPSA') ? sdk : 0, file_size: size, total_pkg_size: size, has_icon: icon ? 1 : 0,
      icon_offset: iconOffset, icon_size: icon ? icon.length : 0, localized_titles: localizedTitles, default_language: reportedLanguage,
      is_multipart: 0, is_valid: 1,
    },
  };
  if (sha256) result.sha256 = sha256;
  return result;
}

// ───────────────────────── demo catalogue ─────────────────────────

const gb = (n) => Math.round(n * GiB);
const mb = (n) => Math.round(n * MiB);

/** Fictional library used for the demo, the screenshots and end-to-end tests. */
export const DEMO_CATALOGUE = [
  { platform: 'ps5', titleId: 'PPSA10001', title: 'Neon Drift: Afterburn', art: 'sunGrid', sdk: 0x09000001, packages: [
    { kind: 'base', version: '01.000.000', size: gb(41.2), label: '41.2 GB' },
    { kind: 'update', version: '01.040.000', size: gb(6.3), label: '6.3 GB' },
    { kind: 'dlc', title: 'Midnight Circuit Pack', size: gb(1.1), label: '1.1 GB' },
    { kind: 'dlc', title: 'Chrome Legends Pack', size: mb(820), label: '820 MB' },
  ] },
  { platform: 'ps5', titleId: 'PPSA10002', title: 'Hollow Tides', art: 'tides', packages: [
    { kind: 'base', version: '01.000.000', size: gb(58.7), label: '58.7 GB' },
    { kind: 'update', version: '01.012.000', size: gb(2.1), label: '2.1 GB' },
  ] },
  { platform: 'ps5', titleId: 'PPSA10003', title: 'Ashen Crown: Reforged', art: 'crown', sdk: 0x10000001, packages: [
    { kind: 'base', version: '01.000.000', size: gb(87.4), label: '87.4 GB' },
    { kind: 'update', version: '01.105.000', size: gb(11.8), label: '11.8 GB' },
    { kind: 'dlc', title: 'The Sunken Court', size: gb(9.6), label: '9.6 GB' },
    { kind: 'dlc', title: 'Ember Regalia Set', size: mb(310), label: '310 MB' },
    { kind: 'dlc', title: 'Crownless Mode', size: mb(64), label: '64 MB' },
  ] },
  { platform: 'ps5', titleId: 'PPSA10004', title: 'Starfall Cartographer', art: 'planet', packages: [
    { kind: 'base', version: '01.000.000', size: gb(12.9), label: '12.9 GB' },
  ] },
  { platform: 'ps5', titleId: 'PPSA10005', title: 'Gridlock Protocol', art: 'circuit', packages: [
    { kind: 'base', version: '01.000.000', size: gb(24.6), label: '24.6 GB' },
    { kind: 'update', version: '01.003.000', size: mb(940), label: '940 MB' },
  ] },
  { platform: 'ps5', titleId: 'PPSA10006', title: 'Lumen & The Lantern Thief', art: 'lantern',
    localizedTitles: { 'ja-JP': 'ルーメンとランタン泥棒', 'pt-BR': 'Lumen e o Ladrão de Lanternas' }, packages: [
      { kind: 'base', version: '01.000.000', size: gb(7.4), label: '7.4 GB' },
    ] },
  { platform: 'ps5', titleId: 'PPSA10007', title: 'Verdant Engine', art: 'engine', packages: [
    { kind: 'update', version: '01.020.000', size: gb(3.3), label: '3.3 GB' }, // no base in the library on purpose
  ] },
  { platform: 'ps4', titleId: 'CUSA20001', title: 'Rustbound Outlaws', art: 'mesa', packages: [
    { kind: 'base', version: '01.00', size: gb(33.5), label: '33.5 GB' },
    { kind: 'update', version: '01.07', size: gb(4.4), label: '4.4 GB' },
    { kind: 'dlc', title: "Dead Man's Ledger", size: gb(2.2), label: '2.2 GB' },
  ] },
  { platform: 'ps4', titleId: 'CUSA20002', title: 'Paper Kingdoms', art: 'paper', packages: [
    { kind: 'base', version: '01.00', size: gb(4.2), label: '4.2 GB' },
  ] },
  { platform: 'ps4', titleId: 'CUSA20003', title: 'Midnight Arcade Collection', art: 'arcade', packages: [
    { kind: 'base', version: '01.00', size: gb(9.8), label: '9.8 GB' },
    { kind: 'dlc', title: 'Pixel Legends Cabinet', size: mb(300), label: '300 MB' },
    { kind: 'dlc', title: 'Synthwave Soundtrack', size: mb(140), label: '140 MB' },
    { kind: 'dlc', title: 'Boss Rush Mode', size: mb(75), label: '75 MB' },
    { kind: 'dlc', title: 'CRT Filter Pack', size: mb(40), label: '40 MB' },
  ] },
  { platform: 'ps4', titleId: 'CUSA20004', title: 'Koi Garden Zen', art: 'koi', packages: [
    { kind: 'base', version: '01.00', size: mb(890), label: '890 MB' },
  ] },
  { platform: 'ps5', titleId: 'PKGS00001', title: 'Shelf Companion', art: 'shelf', folder: 'Homebrew', homebrew: true, packages: [
    { kind: 'base', version: '01.000.000', size: mb(46), label: '46 MB' },
  ] },
];

/** 2..24 MiB on a log scale of the nominal size, never a whole number of megabytes. */
function smallSize(nominal, name) {
  const low = Math.log(46 * MiB);
  const high = Math.log(87.4 * GiB);
  const t = Math.max(0, Math.min(1, (Math.log(nominal) - low) / (high - low)));
  return Math.round(2 + 22 * t) * MiB + 1 + (hash32(name) % 60000);
}

async function iconOverride(dir, names) {
  if (!dir) return null;
  for (const name of names) {
    try {
      return await fs.readFile(path.join(dir, `${name}.png`));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return null;
}

/**
 * Write the demo library below `dir`:
 *   PS5/<Game>/<Game> [TITLEID] [BASE] v01.000.000.pkg, .../DLC/<Add-on> [TITLEID] [DLC] v01.000.000.pkg,
 *   PS4/<Game>/..., Homebrew/...
 *
 * @param {string} dir
 * @param {object} [options]
 * @param {boolean} [options.small=false]  2-24 MiB files of deterministic random bytes instead of sparse multi-GB files
 * @param {string} [options.icons]         directory with <TITLE_ID>.png / <content_id>.png overrides
 * @returns {Promise<object[]>} one entry per package, in catalogue order (see buildPkg, plus relPath, gameTitle, label, nominalSize)
 */
export async function writeDemoLibrary(dir, { small = false, icons } = {}) {
  if (!dir) throw new TypeError('writeDemoLibrary: a target directory is required');
  const written = [];
  const dlcIds = new Set();
  for (const game of DEMO_CATALOGUE) {
    const folder = game.folder ?? (game.platform === 'ps4' ? 'PS4' : 'PS5');
    const gameDir = game.folder ? folder : path.join(folder, safeName(game.title));
    const gameContentId = makeContentId(game.titleId, game.title);
    let addOn = 0;
    for (const pkg of game.packages) {
      const isDlc = pkg.kind === 'dlc';
      const title = isDlc ? pkg.title : game.title;
      const version = pkg.version ?? (game.platform === 'ps4' ? '01.00' : '01.000.000');
      const contentId = isDlc ? makeContentId(game.titleId, pkg.title) : gameContentId;
      if (isDlc) {
        if (dlcIds.has(contentId)) throw new Error(`Duplicate DLC content id ${contentId}`);
        dlcIds.add(contentId);
        addOn++;
      }
      const fileName = `${safeName(title)} [${game.titleId}] [${pkg.kind.toUpperCase()}] v${version}.pkg`;
      const relPath = path.join(gameDir, isDlc ? 'DLC' : '', fileName);
      const override = await iconOverride(icons, isDlc ? [contentId] : [game.titleId, contentId]);
      const built = await buildPkg({
        path: path.join(dir, relPath), platform: game.platform, titleId: game.titleId, title, kind: pkg.kind, version, contentId,
        size: small ? smallSize(pkg.size, fileName) : pkg.size + 4096 * (1 + (hash32(fileName) % 11)),
        fill: small ? 'random' : 'sparse', sdk: isDlc ? 0 : game.sdk, homebrew: game.homebrew,
        localizedTitles: isDlc ? undefined : game.localizedTitles,
        icon: override ?? undefined, art: game.art, artSeed: isDlc ? pkg.title : game.title, addOn: isDlc ? addOn : 0,
      });
      written.push({ ...built, relPath, gameTitle: game.title, label: pkg.label, nominalSize: pkg.size });
    }
  }
  return written;
}

/**
 * Options for startMockConsole() that describe a console on which the given
 * catalogue entries are already installed.
 */
export function catalogueSeed(entries) {
  const installed = {};
  const installedDlc = [];
  const order = { base: 0, update: 1, dlc: 2 };
  for (const entry of [...entries].sort((a, b) => order[a.kind] - order[b.kind])) {
    if (entry.kind === 'dlc') installedDlc.push(entry.contentId);
    else installed[entry.titleId] = entry.appVersion;
  }
  return { installed, installedDlc };
}

// ───────────────────────── CLI ─────────────────────────

const HELP = `Fixture PKG generator: writes the PKG Shelf demo library

Usage: node tools/make-fixtures.mjs --out <dir> [options]

  --out <dir>      target directory (created if missing)
  --small          2-24 MiB files of deterministic random bytes (hash-verifiable)
                   instead of sparse files with realistic multi-GB sizes
  --icons <dir>    use <TITLE_ID>.png / <content_id>.png from this directory as cover art
  --json           print the catalogue metadata as JSON instead of a table
  --manifest <f>   also write the catalogue metadata to this JSON file
  --help           this text
`;

function formatSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i < 2 ? 0 : 1)} ${units[i]}`;
}

async function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--small') args.small = true;
    else if (arg === '--json') args.json = true;
    else if (['--out', '--icons', '--manifest'].includes(arg)) {
      if (argv[i + 1] === undefined) throw new Error(`Option ${arg} needs a value`);
      args[arg.slice(2)] = argv[++i];
    } else if (/^--(out|icons|manifest)=/.test(arg)) args[arg.slice(2, arg.indexOf('='))] = arg.slice(arg.indexOf('=') + 1);
    else throw new Error(`Unknown argument "${arg}" (see --help)`);
  }
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (!args.out) throw new Error('--out <dir> is required (see --help)');
  const entries = await writeDemoLibrary(path.resolve(args.out), { small: Boolean(args.small), icons: args.icons && path.resolve(args.icons) });
  if (args.manifest) await fs.writeFile(path.resolve(args.manifest), `${JSON.stringify(entries, null, 2)}\n`);
  if (args.json) {
    process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
    return;
  }
  for (const entry of entries) {
    console.log(`${formatSize(entry.size).padStart(9)}  ${entry.kind.padEnd(6)} ${entry.titleId}  ${entry.relPath}`);
  }
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  console.log(`${entries.length} packages, ${formatSize(total)} ${args.small ? 'of random bytes' : 'apparent size (sparse on disk)'} in ${path.resolve(args.out)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`make-fixtures: ${error.message}`);
    process.exit(1);
  });
}
