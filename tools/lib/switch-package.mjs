// Writes Nintendo Switch packages (NSP, NSZ, XCI) for tests and the demo:
// fictional games, encrypted like real ones but with keys made up here. The
// big program archive is a hole in the file, so a "6 GB" game takes little disk.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SwitchKeys, parseKeyFile } from '../../server/switch/keys.js';
import { LANGUAGES, counterFor, xtsHeader } from '../../server/switch/parser.js';

const made = (name, length = 16) => crypto.createHash('sha256').update(`pkg-shelf fixture ${name}`).digest().subarray(0, length);
// Not console keys: hashes of the names above.
export const FIXTURE_KEYS = [
  ['header_key', 32], ['master_key_00'], ['master_key_01'], ['titlekek_source'],
  ['aes_kek_generation_source'], ['aes_key_generation_source'], ['key_area_key_application_source'],
].map(([name, length]) => `${name} = ${made(name, length).toString('hex')}`).join('\n') + '\n';

const keys = new SwitchKeys(parseKeyFile(FIXTURE_KEYS));
const ecbEncrypt = (key, data) => {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null).setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
};
const align = (value, to) => Math.ceil(value / to) * to;
const padTo = (buffer, to) => Buffer.concat([buffer, Buffer.alloc(align(buffer.length, to) - buffer.length)]);

function fileTable(magic, files) {
  const entrySize = magic === 'HFS0' ? 0x40 : 0x18;
  const names = padTo(Buffer.from(files.map((file) => `${file.name}\0`).join('')), 0x20);
  const head = Buffer.alloc(0x10 + files.length * entrySize);
  head.write(magic, 0, 'latin1');
  head.writeUInt32LE(files.length, 4);
  head.writeUInt32LE(names.length, 8);
  let offset = 0;
  let nameAt = 0;
  files.forEach((file, index) => {
    const at = 0x10 + index * entrySize;
    head.writeBigUInt64LE(BigInt(offset), at);
    head.writeBigUInt64LE(BigInt(file.size ?? file.data.length), at + 8);
    head.writeUInt32LE(nameAt, at + 0x10);
    offset += file.size ?? file.data.length;
    nameAt += Buffer.byteLength(file.name) + 1;
  });
  return Buffer.concat([head, names]);
}
const pfs0 = (files) => Buffer.concat([fileTable('PFS0', files), ...files.map((file) => file.data)]);

function romfs(files) {
  const entries = [];
  const blobs = [];
  let dataAt = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const entry = Buffer.alloc(0x20 + align(name.length, 4));
    entry.writeUInt32LE(0xffffffff, 4);
    entry.writeBigUInt64LE(BigInt(dataAt), 8);
    entry.writeBigUInt64LE(BigInt(file.data.length), 0x10);
    entry.writeUInt32LE(0xffffffff, 0x18);
    entry.writeUInt32LE(name.length, 0x1c);
    name.copy(entry, 0x20);
    entries.push(entry);
    const blob = padTo(file.data, 0x10);
    blobs.push(blob);
    dataAt += blob.length;
  }
  const table = Buffer.concat(entries);
  const header = Buffer.alloc(0x200);
  const dataOffset = align(0x200 + table.length, 0x200);
  header.writeBigUInt64LE(0x50n, 0);
  header.writeBigUInt64LE(0x200n, 0x38);
  header.writeBigUInt64LE(BigInt(table.length), 0x40);
  header.writeBigUInt64LE(BigInt(dataOffset), 0x48);
  return Buffer.concat([header, table, Buffer.alloc(dataOffset - 0x200 - table.length), ...blobs]);
}

// generation: the master key used. titleKey: encrypt with it, the way eShop
// games are (the key then travels in the ticket), instead of the key area.
function nca({ contentType, programId, data, isRomfs, generation = 0, titleKey = null, sdk = [15, 3, 0] }) {
  const inner = 0x400; // where the file system starts inside the section
  const section = padTo(Buffer.concat([Buffer.alloc(inner), data]), 0x200);
  const header = Buffer.alloc(0xc00);
  header.write('NCA3', 0x200, 'latin1');
  header[0x205] = contentType;
  header[0x206] = Math.min(generation + 1, 2);
  header[0x220] = generation + 1;
  header.writeBigUInt64LE(BigInt(header.length + section.length), 0x208);
  header.writeBigUInt64LE(BigInt(`0x${programId}`), 0x210);
  [header[0x21f], header[0x21e], header[0x21d]] = sdk;
  header.writeUInt32LE(0xc00 / 0x200, 0x240);
  header.writeUInt32LE((0xc00 + section.length) / 0x200, 0x244);
  let key = titleKey;
  if (titleKey) {
    header.writeBigUInt64BE(BigInt(`0x${programId}`), 0x230);
    header[0x23f] = generation + 1;
  } else {
    key = made(`section ${programId} ${contentType}`);
    ecbEncrypt(keys.keyAreaKey(0, generation), Buffer.concat([Buffer.alloc(32), key, Buffer.alloc(16)])).copy(header, 0x300);
  }
  const fsHeader = header.subarray(0x400, 0x600);
  fsHeader[2] = isRomfs ? 0 : 1;
  fsHeader[3] = isRomfs ? 3 : 2;
  fsHeader[4] = 3;
  const at = isRomfs ? 0x90 : 0x40;
  fsHeader.writeBigUInt64LE(BigInt(inner), at);
  fsHeader.writeBigUInt64LE(BigInt(data.length), at + 8);
  fsHeader.writeUInt32LE(contentType, 0x144);
  const cipher = crypto.createCipheriv('aes-128-ctr', key, counterFor(fsHeader, 0xc00));
  const body = cipher.update(section);
  return Buffer.concat([xtsHeader(keys.headerKey, header, { encrypt: true }), body]);
}

const TYPE = { base: 0x80, update: 0x81, dlc: 0x82 };
const packVersion = (text) => {
  const [major = 0, minor = 0, micro = 0] = String(text || '').split('.').map(Number);
  return ((major << 26) | (minor << 20) | (micro << 16)) >>> 0;
};

function cnmt({ kind, id, applicationId, version, requiredSystem, contents }) {
  const head = Buffer.alloc(0x20 + 0x10);
  head.writeBigUInt64LE(BigInt(`0x${id}`), 0);
  head.writeUInt32LE(version, 8);
  head[0x0c] = TYPE[kind];
  head.writeUInt16LE(0x10, 0x0e);
  head.writeUInt16LE(contents.length, 0x10);
  head.writeBigUInt64LE(BigInt(`0x${kind === 'base' ? id : applicationId}`), 0x20);
  head.writeUInt32LE(kind === 'dlc' ? 0 : packVersion(requiredSystem), 0x28);
  return Buffer.concat([head, ...contents.map((content) => {
    const entry = Buffer.alloc(0x38);
    Buffer.from(content.id, 'hex').copy(entry, 0x20);
    entry.writeUIntLE(content.size, 0x30, 5);
    entry[0x36] = content.type;
    return entry;
  })]);
}

export function nacp({ titles, publisher, displayVersion }) {
  const data = Buffer.alloc(0x4000);
  LANGUAGES.forEach(([tag], index) => {
    if (!titles[tag]) return;
    data.write(titles[tag], index * 0x300);
    data.write(publisher || '', index * 0x300 + 0x200);
  });
  data.write(displayVersion || '', 0x3060);
  return data;
}

// The archives of one game, update or DLC.
function contentsOf(spec) {
  const { kind = 'base', applicationId, id = applicationId, version = 0, titles = {}, publisher = '', displayVersion = '1.0.0', requiredSystem = '', icon = null, size = 0, installSize = size, eshop = false, generation = 0 } = spec;
  const files = [];
  const contents = [];
  const titleKey = eshop ? made(`title key ${id}`) : null;
  const add = (type, data, extension = 'nca', virtual = {}) => {
    const name = made(`content ${id} ${version} ${type}`).toString('hex');
    files.push({ name: `${name}.${extension}`, data, ...virtual });
    contents.push({ id: name, type, size: virtual.installSize ?? data.length });
  };
  if (size) add(kind === 'dlc' ? 2 : 1, Buffer.alloc(0), spec.compressed ? 'ncz' : 'nca', { size, installSize });
  if (kind !== 'dlc') {
    const list = [{ name: 'control.nacp', data: nacp({ titles, publisher, displayVersion }) }];
    if (icon) list.push({ name: 'icon_AmericanEnglish.dat', data: icon });
    add(3, nca({ contentType: 2, programId: id, data: romfs(list), isRomfs: true, generation, titleKey }));
  }
  const meta = nca({ contentType: 1, programId: id, data: pfs0([{ name: `Application_${id.toLowerCase()}.cnmt`, data: cnmt({ kind, id, applicationId, version, requiredSystem, contents }) }]), generation });
  files.push({ name: `${made(`meta ${id} ${version}`).toString('hex')}.cnmt.nca`, data: meta });
  if (titleKey) {
    const ticket = Buffer.alloc(0x2c0);
    ecbEncrypt(keys.titleKek(generation), titleKey).copy(ticket, 0x180);
    files.push({ name: `${id.toLowerCase()}${(generation + 1).toString(16).padStart(16, '0')}.tik`, data: ticket });
  }
  return files;
}

/**
 * specs: one or several titles for the same file. Each is { kind, applicationId, id,
 * version, displayVersion, titles, publisher, requiredSystem, icon, size, eshop }.
 * The format follows the extension of `file`.
 */
export async function buildSwitchPackage(file, specs) {
  const compressed = /z$/i.test(file);
  const files = [specs].flat().flatMap((spec) => contentsOf({ ...spec, compressed }));
  const cartridge = /\.xc[iz]$/i.test(file);
  let head;
  if (cartridge) {
    const secure = fileTable('HFS0', files);
    const secureSize = files.reduce((sum, entry) => sum + (entry.size ?? entry.data.length), secure.length);
    const root = fileTable('HFS0', [{ name: 'update', size: 0 }, { name: 'normal', size: 0 }, { name: 'secure', size: secureSize }]);
    const header = Buffer.alloc(0xf000);
    header.write('HEAD', 0x100, 'latin1');
    header.writeBigUInt64LE(0xf000n, 0x130);
    header.writeBigUInt64LE(BigInt(root.length), 0x138);
    head = Buffer.concat([header, root, secure]);
  } else {
    head = fileTable('PFS0', files);
  }
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const handle = await fs.promises.open(file, 'w');
  try {
    await handle.write(head, 0, head.length, 0);
    let at = head.length;
    for (const entry of files) {
      if (entry.data.length) await handle.write(entry.data, 0, entry.data.length, at);
      at += entry.size ?? entry.data.length;
    }
    await handle.truncate(at);
    return { file, size: at };
  } finally {
    await handle.close();
  }
}

