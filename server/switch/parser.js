// Metadata of Nintendo Switch packages: NSP, NSZ, XCI and XCZ.
//
// All four hold a flat list of NCA archives. One small archive (Meta, holding
// a .cnmt) says which title, version and kind the package is; another (Control)
// holds the name, publisher, display version and icon. Only those two are
// opened, so a 15 GB game costs a few reads. Layouts: https://switchbrew.org
// (NCA, NCM Content Meta, NACP, XCI) and the RomFS/PFS0/HFS0 pages there.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { aesEcbDecrypt } from './keys.js';

export const SWITCH_FILE = /\.(nsp|nsz|xci|xcz)$/i;

const MiB = 1024 * 1024;
const MAX_ENTRIES = 8192;
const MAX_NAMES = 2 * MiB;
const MAX_METAS = 4096; // packages can bundle a game with all of its DLC
const MAX_ICON = 2 * MiB;
const SECTOR = 0x200;
const NCA_HEADER = 0xc00;
const CONTENT_TYPE = { meta: 1, control: 2 };
const META_KIND = { 0x80: 'base', 0x81: 'update', 0x82: 'dlc' };
const KIND_ORDER = { base: 0, update: 1, dlc: 2 };
const CNMT_CONTROL = 3;

// NACP title entries and icon files, in the console's order.
export const LANGUAGES = [
  ['en-US', 'AmericanEnglish'], ['en-GB', 'BritishEnglish'], ['ja-JP', 'Japanese'], ['fr-FR', 'French'],
  ['de-DE', 'German'], ['es-419', 'LatinAmericanSpanish'], ['es-ES', 'Spanish'], ['it-IT', 'Italian'],
  ['nl-NL', 'Dutch'], ['fr-CA', 'CanadianFrench'], ['pt-PT', 'Portuguese'], ['ru-RU', 'Russian'],
  ['ko-KR', 'Korean'], ['zh-Hant', 'TraditionalChinese'], ['zh-Hans', 'SimplifiedChinese'], ['pt-BR', 'BrazilianPortuguese'],
];

export class SwitchParseError extends Error {
  constructor(message, code = 'ESWITCH') {
    super(message);
    this.name = 'SwitchParseError';
    this.code = code;
  }
}
const fail = (message, code) => { throw new SwitchParseError(message, code); };

const hexId = (value) => value.toString(16).toUpperCase().padStart(16, '0');
const u64 = (buffer, offset) => {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail('Damaged package (impossible offset)');
  return Number(value);
};
const cString = (buffer) => {
  const end = buffer.indexOf(0);
  return buffer.toString('utf8', 0, end < 0 ? buffer.length : end);
};

// ---- readers: read(offset, length) -> Buffer, always the full length -------------
function fileReader(handle, size) {
  return {
    size,
    async read(offset, length) {
      if (offset < 0 || length < 0 || offset + length > size) fail('The file is incomplete', 'ETRUNCATED');
      const buffer = Buffer.alloc(length);
      let done = 0;
      while (done < length) {
        const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
        if (!bytesRead) fail('The file is incomplete', 'ETRUNCATED');
        done += bytesRead;
      }
      return buffer;
    },
  };
}

const slice = (reader, start, size) => ({
  size,
  read(offset, length) {
    if (offset < 0 || length < 0 || offset + length > size) fail('Damaged package (read outside its section)');
    return reader.read(start + offset, length);
  },
});

// ---- PFS0 (NSP) and HFS0 (XCI partitions) ----------------------------------------
async function readFileTable(reader, magic, { checkSizes = false } = {}) {
  const head = await reader.read(0, 0x10);
  if (head.toString('latin1', 0, 4) !== magic) fail('Not a readable Switch package');
  const count = head.readUInt32LE(4);
  const namesSize = head.readUInt32LE(8);
  if (count > MAX_ENTRIES || namesSize > MAX_NAMES) fail('Damaged package (file table)');
  const entrySize = magic === 'HFS0' ? 0x40 : 0x18;
  const table = await reader.read(0x10, count * entrySize + namesSize);
  const names = table.subarray(count * entrySize);
  const base = 0x10 + table.length;
  const files = [];
  for (let i = 0; i < count; i++) {
    const at = i * entrySize;
    const nameAt = table.readUInt32LE(at + 0x10);
    if (nameAt >= names.length) fail('Damaged package (file table)');
    const file = { name: cString(names.subarray(nameAt)), offset: base + u64(table, at), size: u64(table, at + 8) };
    if (checkSizes && file.offset + file.size > reader.size) fail('The file is incomplete', 'ETRUNCATED');
    files.push(file);
  }
  return files;
}

// The files of the package, with offsets from the start of `reader`.
async function listContents(reader) {
  const start = await reader.read(0, Math.min(reader.size, 4));
  if (start.toString('latin1') === 'PFS0') return { container: 'PFS0', files: await readFileTable(reader, 'PFS0', { checkSizes: true }) };
  // Game card image, optionally with the 0x1000 byte key area in front.
  for (const shift of [0, 0x1000]) {
    if (reader.size < shift + SECTOR) break;
    const header = await reader.read(shift, SECTOR);
    if (header.toString('latin1', 0x100, 0x104) !== 'HEAD') continue;
    const rootAt = shift + u64(header, 0x130);
    if (rootAt >= reader.size) fail('The file is incomplete', 'ETRUNCATED');
    const root = await readFileTable(slice(reader, rootAt, reader.size - rootAt), 'HFS0');
    const secure = root.find((entry) => entry.name === 'secure');
    if (!secure) fail('This game card image has no game partition');
    const secureAt = rootAt + secure.offset;
    if (secureAt >= reader.size) fail('The file is incomplete', 'ETRUNCATED');
    const files = await readFileTable(slice(reader, secureAt, reader.size - secureAt), 'HFS0', { checkSizes: true });
    return { container: 'XCI', files: files.map((file) => ({ ...file, offset: secureAt + file.offset })) };
  }
  return fail('Not a readable Switch package');
}

// ---- NCA -------------------------------------------------------------------------
export function xtsHeader(key, data, { encrypt = false } = {}) {
  const make = encrypt ? crypto.createCipheriv : crypto.createDecipheriv;
  const parts = [];
  for (let sector = 0; sector * SECTOR < data.length; sector++) {
    const tweak = Buffer.alloc(16); // Nintendo counts sectors big-endian
    tweak.writeUInt32BE(sector, 12);
    const cipher = make('aes-128-xts', key, tweak);
    parts.push(cipher.update(data.subarray(sector * SECTOR, (sector + 1) * SECTOR)), cipher.final());
  }
  return Buffer.concat(parts);
}

export function counterFor(fsHeader, offset) {
  const counter = Buffer.alloc(16);
  Buffer.from(fsHeader.subarray(0x140, 0x148)).reverse().copy(counter, 0);
  counter.writeBigUInt64BE(BigInt(offset) >> 4n, 8);
  return counter;
}

async function openNca(reader, keys, titleKeyFor) {
  const header = xtsHeader(keys.headerKey, await reader.read(0, NCA_HEADER));
  const magic = header.toString('latin1', 0x200, 0x204);
  if (magic !== 'NCA3') fail(magic === 'NCA2' ? 'Unsupported archive version' : 'The Switch keys do not open this package', 'EKEYS');
  // Generations 0 and 1 are the same first key.
  const generation = Math.max(header[0x206], header[0x220]);
  const master = Math.max(0, generation - 1);
  const rightsId = header.toString('hex', 0x230, 0x240);
  let sectionKey = null;
  if (/^0+$/.test(rightsId)) {
    const areaKey = keys.keyAreaKey(header[0x207], master);
    if (areaKey) sectionKey = aesEcbDecrypt(areaKey, header.subarray(0x300, 0x340)).subarray(0x20, 0x30);
  } else {
    const kek = keys.titleKek(master);
    const titleKey = keys.titleKey(rightsId) || await titleKeyFor(rightsId);
    if (kek && titleKey) sectionKey = aesEcbDecrypt(kek, titleKey);
  }
  return {
    contentType: header[0x205],
    sdk: `${header[0x21f]}.${header[0x21e]}.${header[0x21d]}`,
    // The file system inside section `index`, decrypted.
    section(index) {
      const start = header.readUInt32LE(0x240 + index * 0x10) * SECTOR;
      const end = header.readUInt32LE(0x244 + index * 0x10) * SECTOR;
      if (end <= start) fail('Damaged package (empty archive)');
      const fsHeader = header.subarray(0x400 + index * SECTOR, 0x600 + index * SECTOR);
      const encryption = fsHeader[4];
      if (encryption !== 1 && encryption !== 3) fail('Unsupported archive encryption');
      if (encryption === 3 && !sectionKey) fail(`Needs newer Switch keys (key generation ${master})`, 'EKEYS');
      const raw = slice(reader, start, end - start);
      const decrypted = encryption === 1 ? raw : {
        size: raw.size,
        async read(offset, length) {
          const from = offset - (offset % 16);
          const to = Math.min(raw.size, Math.ceil((offset + length) / 16) * 16);
          if (offset + length > raw.size) fail('Damaged package (read outside its section)');
          const cipher = crypto.createDecipheriv('aes-128-ctr', sectionKey, counterFor(fsHeader, start + from));
          return cipher.update(await raw.read(from, to - from)).subarray(offset - from, offset - from + length);
        },
      };
      const romfs = fsHeader[3] === 3; // IVFC: the data is the last of six levels
      const at = romfs ? 0x90 : 0x40;
      return { romfs, reader: slice(decrypted, u64(fsHeader, at), u64(fsHeader, at + 8)) };
    },
  };
}

// ---- Meta: .cnmt -----------------------------------------------------------------
export const systemVersion = (value) => (value ? `${value >>> 26}.${(value >>> 20) & 0x3f}.${(value >>> 16) & 0xf}` : '');

function parseCnmt(data) {
  if (data.length < 0x20) fail('Damaged package (content list)');
  const id = data.readBigUInt64LE(0);
  const kind = META_KIND[data[0x0c]];
  if (!kind) return null; // system content, delta fragments
  const table = 0x20 + data.readUInt16LE(0x0e);
  const count = data.readUInt16LE(0x10);
  if (table < 0x30 || table + count * 0x38 > data.length) fail('Damaged package (content list)');
  let installSize = 0;
  let control = null;
  for (let i = 0; i < count; i++) {
    const at = table + i * 0x38;
    installSize += data.readUIntLE(at + 0x30, 5);
    if (data[at + 0x36] === CNMT_CONTROL && !control) control = data.toString('hex', at + 0x20, at + 0x30);
  }
  return {
    kind,
    id: hexId(id),
    applicationId: hexId(kind === 'base' ? id : data.readBigUInt64LE(0x20)),
    version: data.readUInt32LE(8),
    // DLC states the game version it needs here, not a system version.
    requiredSystem: kind === 'dlc' ? '' : systemVersion(data.readUInt32LE(0x28)),
    installSize,
    control,
  };
}

async function readMeta(reader, keys, titleKeyFor) {
  const nca = await openNca(reader, keys, titleKeyFor);
  if (nca.contentType !== CONTENT_TYPE.meta) fail('Damaged package (content list)');
  const { reader: fs0 } = nca.section(0);
  const file = (await readFileTable(fs0, 'PFS0')).find((entry) => /\.cnmt$/i.test(entry.name));
  if (!file || file.size > 4 * MiB) fail('Damaged package (content list)');
  const meta = parseCnmt(await fs0.read(file.offset, file.size));
  return meta && { ...meta, sdk: nca.sdk };
}

// ---- Control: control.nacp and icons ------------------------------------------------
async function listRomfs(reader) {
  const header = await reader.read(0, 0x50);
  const metaAt = u64(header, 0x38);
  const metaSize = u64(header, 0x40);
  const dataAt = u64(header, 0x48);
  if (metaSize > MAX_NAMES) fail('Damaged package (file list)');
  const table = await reader.read(metaAt, metaSize);
  const files = [];
  for (let at = 0; at + 0x20 <= table.length && files.length < 256;) {
    const nameSize = table.readUInt32LE(at + 0x1c);
    if (at + 0x20 + nameSize > table.length) break;
    files.push({ name: table.toString('utf8', at + 0x20, at + 0x20 + nameSize), offset: dataAt + u64(table, at + 8), size: u64(table, at + 0x10) });
    at += 0x20 + Math.ceil(nameSize / 4) * 4;
  }
  return files;
}

export function parseNacp(data) {
  if (data.length < 0x4000) fail('Damaged package (game details)');
  // System 21 can store the names compressed, to make room for more languages.
  let names = data.subarray(0, 0x3000);
  if (data[0x3215] === 1) names = zlib.inflateRawSync(data.subarray(2, 2 + data.readUInt16LE(0)), { maxOutputLength: 64 * 1024 });
  const titles = {};
  let publisher = '';
  for (const [index, [tag]] of LANGUAGES.entries()) {
    const entry = names.subarray(index * 0x300, (index + 1) * 0x300);
    if (entry.length < 0x300) break;
    const name = cString(entry.subarray(0, 0x200)).replace(/\s+/g, ' ').trim();
    if (!name) continue;
    titles[tag] = name;
    publisher ||= cString(entry.subarray(0x200, 0x300)).trim();
  }
  return { titles, publisher, displayVersion: cString(data.subarray(0x3060, 0x3070)).trim() };
}

function isPicture(data) {
  return (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) || data.readUInt32BE(0) === 0x89504e47;
}

async function readControl(reader, keys, titleKeyFor) {
  const nca = await openNca(reader, keys, titleKeyFor);
  const { romfs, reader: files } = nca.section(0);
  if (nca.contentType !== CONTENT_TYPE.control || !romfs) fail('Damaged package (game details)');
  const list = await listRomfs(files);
  const nacpFile = list.find((entry) => entry.name === 'control.nacp');
  if (!nacpFile || nacpFile.size > MiB) fail('Damaged package (game details)');
  const details = parseNacp(await files.read(nacpFile.offset, nacpFile.size));
  const icons = new Map(list.filter((entry) => /^icon_\w+\.dat$/.test(entry.name)).map((entry) => [entry.name.slice(5, -4), entry]));
  const wanted = LANGUAGES.map(([, name]) => icons.get(name)).find(Boolean);
  let icon = null;
  if (wanted && wanted.size >= 8 && wanted.size <= MAX_ICON) {
    const data = await files.read(wanted.offset, wanted.size);
    if (isPicture(data)) icon = data;
  }
  return { ...details, icon };
}

// ---- file names --------------------------------------------------------------------
// "Name [DLC Extra Costume][0100ABCD12345001][v65536] (1.2 GB).nsp" - what the
// community's dump tools write. The only source of DLC names (DLC carries none),
// and of everything else when there are no keys.
export function parseFileName(filename) {
  const stem = path.basename(filename).replace(SWITCH_FILE, '');
  const id = /\b(0[0-9A-F]{15})\b/i.exec(stem)?.[1].toUpperCase() || '';
  const version = /[[(]?\bv(\d{1,10})\b[\])]/i.exec(stem)?.[1];
  const tagged = /\[\s*DLC[\s:_-]+([^[\]]+?)\s*[\][]/i.exec(stem) || /\[\s*([^[\]]+?)\s+DLC\s*\]/i.exec(stem);
  const dlc = tagged?.[1].trim() || '';
  const name = stem.split(/\s*\[/)[0].replace(/\s*\((?:[\d.,]+\s*[KMGT]i?B|v?[\d.]+)\)\s*/gi, ' ').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  return { id, version: version === undefined ? null : Number(version), dlc, name: name || stem };
}

// What a title ID alone tells: updates end in 800, DLC sits 0x1000 above its game.
export function kindOfId(id) {
  if (!/^[0-9A-F]{16}$/.test(id)) return { kind: 'unknown', applicationId: '' };
  const value = BigInt(`0x${id}`);
  const low = value & 0xfffn;
  if (low === 0x800n) return { kind: 'update', applicationId: hexId(value - 0x800n) };
  // Games are aligned to 0x2000; an odd 0x1000 block, or anything inside it, is DLC.
  if (low === 0n && !(value & 0x1000n)) return { kind: 'base', applicationId: id };
  return { kind: 'dlc', applicationId: hexId((value & ~0xfffn) - ((value & 0x1000n) ? 0x1000n : 0n)) };
}

const SWITCH2 = /^04/; // Switch 2 titles; Switch titles start with 01

function record(filename, { format, meta, control, metas = [], limited = '' }) {
  const named = parseFileName(filename);
  if (SWITCH2.test(meta.applicationId || meta.id)) fail('Nintendo Switch 2 games are not supported', 'EUNSUPPORTED');
  const titles = control?.titles || {};
  const inherited = titles['en-US'] || titles['en-GB'] || Object.values(titles)[0] || '';
  const others = metas.filter((other) => other !== meta);
  return {
    title_id: meta.applicationId || meta.id,
    title_name: (meta.kind === 'dlc' ? named.dlc : '') || inherited || named.name,
    localized_titles: meta.kind === 'dlc' ? {} : titles,
    default_language: inherited && meta.kind !== 'dlc' ? Object.keys(titles).find((tag) => titles[tag] === inherited) : '',
    content_id: meta.id,
    // DLC and packages without readable details have only the numeric version.
    app_version: control?.displayVersion || (meta.version ? String(meta.version) : ''),
    pkg_type: meta.kind,
    sdk_target: meta.sdk || '',
    total_pkg_size: 0,
    content_version: meta.version ?? 0,
    publisher: control?.publisher || '',
    required_system: meta.requiredSystem || '',
    install_size: metas.reduce((sum, other) => sum + other.installSize, 0),
    bundled: others.map((other) => ({ pkg_type: other.kind, content_id: other.id, content_version: other.version })),
    limited,
    format,
    icon: control?.icon || null,
  };
}

/**
 * Reads one package. `keys` is a SwitchKeys; without usable keys (or when the
 * package needs newer ones) the result comes from the file name and `limited`
 * says why. Throws SwitchParseError for files that are not complete packages.
 */
export async function parseSwitchPackage(file, keys) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const reader = fileReader(handle, (await handle.stat()).size);
    const { container, files } = await listContents(reader);
    const format = path.extname(file).slice(1).toUpperCase() || (container === 'XCI' ? 'XCI' : 'NSP');
    const fromName = (limited) => {
      const named = parseFileName(file);
      // A ticket is named after its rights ID, which starts with the title ID.
      const ticket = files.find((entry) => /^[0-9a-f]{32}\.tik$/i.test(entry.name))?.name.slice(0, 16).toUpperCase();
      const id = named.id || ticket || '';
      return record(file, { format, meta: { id, ...kindOfId(id), version: named.version ?? 0, installSize: 0 }, limited });
    };
    if (!keys?.usable) return fromName('No Switch keys: details come from the file name');

    const titleKeyFor = async (rightsId) => {
      const ticket = files.find((entry) => entry.name.toLowerCase() === `${rightsId}.tik`);
      if (!ticket || ticket.size < 0x2a0 || ticket.size > MiB) return null;
      const data = await reader.read(ticket.offset, 0x2a0);
      // Common tickets keep the title key at 0x180; personalised ones (RSA) can't be opened.
      return data[0x281] === 0 ? data.subarray(0x180, 0x190) : null;
    };
    const open = (entry) => slice(reader, entry.offset, entry.size);
    try {
      const metaFiles = files.filter((entry) => /\.cnmt\.nca$/i.test(entry.name)).slice(0, MAX_METAS);
      if (!metaFiles.length) fail('This package has no content list');
      const metas = [];
      for (const entry of metaFiles) {
        const meta = await readMeta(open(entry), keys, titleKeyFor);
        if (meta) metas.push(meta);
      }
      if (!metas.length) fail('Not a game, update or DLC');
      metas.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.version - a.version);
      const meta = metas[0];
      // A bundle with its update runs, and is named, as the updated game.
      const described = [metas.find((other) => other.kind === 'update' && other.applicationId === meta.applicationId), meta].filter(Boolean);
      let control = null;
      let limited = '';
      for (const other of meta.kind === 'dlc' ? [] : described) {
        const entry = other.control && files.find((candidate) => candidate.name.toLowerCase() === `${other.control}.nca`);
        if (!entry) continue;
        try {
          control = await readControl(open(entry), keys, titleKeyFor);
          break;
        } catch (error) {
          if (error.code === 'ETRUNCATED') throw error;
          limited = error.message;
        }
      }
      return record(file, { format, meta, control, metas, limited: control ? '' : limited });
    } catch (error) {
      if (error.code === 'EKEYS') return fromName(error.message);
      throw error;
    }
  } finally {
    await handle.close();
  }
}
