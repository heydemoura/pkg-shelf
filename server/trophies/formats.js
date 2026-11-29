// Readers for the PS5's trophy files. Layouts are documented in docs/trophies.md
// (worked out on firmware 12.20; all numbers big-endian, nothing encrypted).
import crypto from 'node:crypto';

const SET_ID = /NPWR\d{5}_\d{2}/;
// TRPTITLE.DAT times are microseconds since 0001-01-01 00:00 UTC.
const YEAR_ONE_US = 62135596800000000n;

export class FormatError extends Error {}

// The trophy set ID (NPWR12345_00) inside an npbind.dat file, or ''.
export function setIdFromNpbind(buffer) {
  return SET_ID.exec(buffer.toString('latin1'))?.[0] || '';
}

// username.dat: the console user's name, zero padded.
export function userName(buffer) {
  const end = buffer.indexOf(0);
  return buffer.subarray(0, end < 0 ? buffer.length : end).toString('utf8').trim();
}

// TRPTITLE.DAT ("T2PD"): one user's progress in one set.
// Returns { setId, trophies: Map(id -> { earned, earnedAt (ms or 0) }) }.
export function readProgress(buffer) {
  if (buffer.length < 0x40 || buffer.toString('latin1', 0, 4) !== 'T2PD') throw new FormatError('Not a TRPTITLE.DAT file');
  const blockSize = Number(buffer.readBigUInt64BE(0x08));
  const blocks = Number(buffer.readBigUInt64BE(0x20));
  if (blockSize !== 0x420 || !blocks || 0x40 + blocks * blockSize > buffer.length) throw new FormatError('Unexpected TRPTITLE.DAT layout');
  // Every block is 0x400 bytes of data followed by their SHA-256. A mismatch
  // usually means the console rewrote the file while it was being read.
  const parts = [];
  for (let i = 0; i < blocks; i++) {
    const start = 0x40 + i * blockSize;
    const data = buffer.subarray(start, start + 0x400);
    if (!crypto.createHash('sha256').update(data).digest().equals(buffer.subarray(start + 0x400, start + blockSize))) {
      throw new FormatError('TRPTITLE.DAT failed its checksum (it may have changed while it was read)');
    }
    parts.push(data);
  }
  const stream = Buffer.concat(parts);
  if (stream.toString('latin1', 0, 4) !== 'T2TD') throw new FormatError('TRPTITLE.DAT has no table of contents');
  const entries = stream.readUInt32BE(0x08);
  let setId = '';
  const trophies = new Map();
  for (let e = 0; e < entries; e++) {
    const at = 0x30 + e * 0x20;
    if (at + 0x18 > stream.length) break;
    const type = stream.readUInt32BE(at);
    const body = stream.readUInt32BE(at + 0x04);
    const count = stream.readUInt32BE(at + 0x0c);
    const first = Number(stream.readBigUInt64BE(at + 0x10));
    for (let r = 0; r < count; r++) {
      const start = first + r * (0x10 + body) + 0x10;
      if (start + body > stream.length) throw new FormatError('TRPTITLE.DAT record out of range');
      const record = stream.subarray(start, start + body);
      if (type === 0x300) setId = SET_ID.exec(record.toString('latin1'))?.[0] || setId;
      if (type === 0x800 && body >= 0x18) {
        const id = record.readUInt32BE(0);
        const earned = (record.readUInt32BE(4) & 1) === 1;
        const stamp = record.readBigUInt64BE(0x10);
        const earnedAt = earned && stamp > YEAR_ONE_US ? Number((stamp - YEAR_ONE_US) / 1000n) : 0;
        trophies.set(id, { earned, earnedAt });
      }
    }
  }
  return { setId, trophies };
}

// TROPHY.UCP: a plain archive. Returns its table: Map(name -> { offset, size }).
// `head` must hold at least the header and the table (tableSize(head) bytes).
export function ucpTableSize(head) {
  if (head.length < 0x18 || head.readUInt32BE(0) !== 0xb228c60a) throw new FormatError('Not a TROPHY.UCP file');
  return 0x60 + head.readUInt32BE(0x10) * head.readUInt32BE(0x14);
}

export function readUcpTable(head) {
  const size = ucpTableSize(head);
  if (head.length < size) throw new FormatError('TROPHY.UCP table is incomplete');
  const total = Number(head.readBigUInt64BE(0x08));
  const count = head.readUInt32BE(0x10);
  const row = head.readUInt32BE(0x14);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    const at = 0x60 + i * row;
    const raw = head.subarray(at, at + 32);
    const name = raw.subarray(0, raw.indexOf(0) < 0 ? 32 : raw.indexOf(0)).toString('utf8');
    const offset = Number(head.readBigUInt64BE(at + 0x20));
    const length = Number(head.readBigUInt64BE(at + 0x28));
    if (!name || offset + length > total) throw new FormatError('TROPHY.UCP table entry out of range');
    files.set(name, { offset, size: length });
  }
  return files;
}

// Picks the trophy text in the preferred language present in the set.
export function pickLanguage(files, defaultLanguage, preferred = ['en-US', 'en-GB']) {
  for (const language of [...preferred, defaultLanguage]) {
    if (language && files.has(`tropmeta_${language}.json`)) return language;
  }
  const any = [...files.keys()].find((name) => /^tropmeta_.+\.json$/.test(name));
  return any ? any.slice('tropmeta_'.length, -'.json'.length) : '';
}

const GRADES = { P: 'platinum', G: 'gold', S: 'silver', B: 'bronze' };

// Combines tropconf.json and tropmeta_<language>.json into one set description.
export function describeSet(conf, meta) {
  const texts = new Map((meta?.metadata?.trophyMetadata || []).map((entry) => [String(entry.id), entry]));
  const trophies = (conf.trophies || []).map((trophy) => {
    const text = texts.get(String(trophy.id)) || {};
    return {
      id: Number.parseInt(trophy.id, 10),
      grade: GRADES[trophy.grade] || 'bronze',
      hidden: Boolean(trophy.hidden),
      name: text.name || `Trophy ${trophy.id}`,
      detail: text.detail || '',
    };
  });
  return {
    setId: conf.trophyNpCommId,
    revision: conf.trophyDefinitionRevision || 0,
    platforms: Array.isArray(conf.platform) ? conf.platform : [],
    name: meta?.metadata?.titleMetadata?.name || conf.trophyNpCommId,
    trophies,
  };
}
