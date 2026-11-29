// SPDX-License-Identifier: GPL-3.0-or-later
//
// Console-side view of a PKG header, for the mock console only.
//
// This is a JavaScript port of pkg_parser_parse_mem() from itsPLK's PKG Manager
// (src/pkg_parser.c, commit 914311f, GPL-3.0): the bounded parser the console
// runs over the first uploaded megabyte of a Direct Install session. It is NOT
// the application's parser (that is the WASM build under server/parser/); it
// exists so the mock sees exactly what a real console would see in segment 0,
// including the cases where it sees nothing (PS5 packages keep their CNT table
// at the end of the file, far outside the cached megabyte).
//
// Deliberately kept: the naive key scanning of param.json, "first titleName
// wins", the version normalisation and the classification order.

const DECODER = new TextDecoder('utf-8');

function cstr(buf, start, max) {
  let end = start;
  const limit = Math.min(buf.length, start + max);
  while (end < limit && buf[end] !== 0) end++;
  return DECODER.decode(buf.subarray(start, end));
}

function memSlice(data, off, size) {
  if (size === 0 || !Number.isSafeInteger(off) || off < 0 || off > data.length) return null;
  if (size > data.length || off > data.length - size) return null;
  return data.subarray(off, off + size);
}

function le64(buf, off) {
  const value = buf.readUInt32LE(off) + buf.readUInt32LE(off + 4) * 4294967296;
  return Number.isSafeInteger(value) ? value : NaN;
}

// json_extract_key(): first occurrence of "key" whose value is a string.
function jsonExtractKey(json, key) {
  const pattern = `"${key}"`;
  let from = 0;
  for (;;) {
    const found = json.indexOf(pattern, from);
    if (found < 0) return null;
    const colon = json.indexOf(':', found + pattern.length);
    if (colon < 0) return null;
    let q = colon + 1;
    while (q < json.length && /\s/.test(json[q])) q++;
    if (json[q] === '"') {
      q++;
      let out = '';
      while (q < json.length && json[q] !== '"') {
        if (json[q] === '\\' && q + 1 < json.length) q++;
        out += json[q];
        q++;
      }
      return out;
    }
    from = found + pattern.length;
  }
}

// sscanf("%d.%d.%d") as used for version strings: returns the parsed integers.
export function scanVersion(text) {
  const parts = [];
  let rest = String(text ?? '');
  for (let i = 0; i < 3; i++) {
    const match = /^\s*([+-]?\d+)/.exec(rest);
    if (!match) break;
    parts.push(parseInt(match[1], 10));
    rest = rest.slice(match[0].length);
    if (rest[0] !== '.') break;
    rest = rest.slice(1);
  }
  return parts;
}

// Version normalisation applied to param.json values by the package parser.
export function jsonVersion(raw) {
  if (!raw) return '';
  const [maj, min, patch] = scanVersion(raw);
  if (patch !== undefined) {
    const pad = (n) => String(n).padStart(2, '0');
    if (min === 0 && patch > 0) return `v${maj}.${pad(patch)}`;
    if (patch === 0) return `v${maj}.${pad(min)}`;
    return `v${maj}.${min}.${patch}`;
  }
  return /^v/i.test(raw) ? raw : `v${raw.slice(0, 29)}`;
}

function parseSfo(sfo) {
  const out = { title: '', title_id: '', version: '', category: '' };
  if (sfo.length < 20 || sfo.readUInt32LE(0) !== 0x46535000) return out;
  const keyStart = sfo.readUInt32LE(8);
  const dataStart = sfo.readUInt32LE(12);
  const count = sfo.readUInt32LE(16);
  if (keyStart >= sfo.length || dataStart >= sfo.length || count > 1024) return out;
  let appVer = '';
  let version = '';
  for (let i = 0; i < count; i++) {
    if (20 + (i + 1) * 16 > sfo.length) break;
    const e = 20 + i * 16;
    const keyOff = sfo.readUInt16LE(e);
    const dataLen = sfo.readUInt32LE(e + 4);
    const dataOff = sfo.readUInt32LE(e + 12);
    if (keyStart + keyOff >= sfo.length) continue;
    if (sfo.indexOf(0, keyStart + keyOff) < 0) continue;
    if (dataOff > sfo.length || dataLen > sfo.length || dataStart + dataOff + dataLen > sfo.length) continue;
    const key = cstr(sfo, keyStart + keyOff, 256);
    const value = cstr(sfo, dataStart + dataOff, dataLen);
    if (key === 'TITLE' && !out.title) out.title = value;
    else if (key === 'TITLE_ID' && !out.title_id) out.title_id = value;
    else if (key === 'CATEGORY' && !out.category) out.category = value;
    else if (key === 'APP_VER' && !appVer) appVer = value;
    else if (key === 'VERSION' && !version) version = value;
  }
  const best = appVer || version;
  if (best) out.version = /^v/i.test(best) ? best : `v${best}`;
  return out;
}

/**
 * Parse the cached prefix of a package the way the console does.
 * @param {Buffer} data  prefix bytes (at most the first megabyte)
 * @param {number} totalSize declared package size
 * @returns {{ok: boolean, stage: number, title_id: string, title_name: string, content_id: string,
 *            app_version: string, pkg_type: string, category: string}}
 */
export function parsePkgPrefix(data, totalSize) {
  const fail = (stage) => ({
    ok: false, stage, title_id: 'UNKNOWN', title_name: 'Package', content_id: '',
    app_version: '', pkg_type: '', category: '',
  });
  if (!data || data.length < 0x80) return fail(1);
  const hdr = data.subarray(0, 0x80);
  const magic = hdr.readUInt32BE(0);
  const isLih = magic === 0x7f4c4948;
  let cnt = 0;
  let found = false;
  if (isLih) {
    const cand = le64(hdr, 0x30);
    const t = memSlice(data, cand, 0x80);
    if (hdr.readUInt16LE(6) === 1 && cand >= 0x80 && (totalSize === 0 || cand + 0x80 <= totalSize) &&
        t && t.readUInt32BE(0) === 0x7f434e54) {
      cnt = cand;
      found = true;
    }
  } else if (magic === 0x7f434e54) {
    found = true;
  } else if (magic === 0x7f464948) {
    const cand = le64(hdr, 0x58);
    const t = memSlice(data, cand, 4);
    if (cand > 0 && (totalSize === 0 || cand < totalSize) && t && t.readUInt32BE(0) === 0x7f434e54) {
      cnt = cand;
      found = true;
    }
    if (!found) {
      const scanEnd = Math.min(data.length, 0x200);
      for (let off = 0x10; off + 8 <= scanEnd; off += 8) {
        const c = le64(data, off);
        if (c >= 0x10000 && (totalSize === 0 || c < totalSize) && c % 0x1000 === 0) {
          const t2 = memSlice(data, c, 4);
          if (t2 && t2.readUInt32BE(0) === 0x7f434e54) {
            cnt = c;
            found = true;
            break;
          }
        }
      }
    }
  }
  if (!found) return fail(2);

  const cntHdr = memSlice(data, cnt, 0x80);
  if (!cntHdr || cntHdr.readUInt32BE(0) !== 0x7f434e54) return fail(3);
  const cntType = cntHdr.readUInt32BE(4);

  let contentId = '';
  for (let i = 0; i < 48; i++) {
    const c = cntHdr[0x40 + i];
    if (c < 32 || c > 126) break;
    contentId += String.fromCharCode(c);
  }

  const entryCount = cntHdr.readUInt32BE(0x10);
  const tableOffset = cntHdr.readUInt32BE(0x18);
  if (entryCount === 0 || entryCount > 2048 || tableOffset > 0x200000) return fail(5);
  const table = memSlice(data, cnt + tableOffset, entryCount * 32);
  if (!table) return fail(6);

  let strOff = 0;
  let strSize = 0;
  for (let i = 0; i < entryCount; i++) {
    if (table.readUInt32BE(i * 32) === 0x0200) {
      strOff = table.readUInt32BE(i * 32 + 16);
      strSize = table.readUInt32BE(i * 32 + 20);
      break;
    }
  }
  const strTable = strSize > 0 && strSize < 65536 ? memSlice(data, cnt + strOff, strSize) : null;

  const out = { ok: true, stage: 0, title_id: '', title_name: '', content_id: contentId, app_version: '', pkg_type: '', category: '' };
  let playgoPatch = false;
  let deltaPatch = false;
  let baseMetadata = false;
  let sfoCategory = false;
  for (let i = 0; i < entryCount; i++) {
    const e = i * 32;
    const type = table.readUInt32BE(e);
    const nameOff = table.readUInt32BE(e + 4);
    const dataOff = table.readUInt32BE(e + 16);
    const dataSize = table.readUInt32BE(e + 20);
    let name = '';
    if (strTable && nameOff < strSize) {
      const candidate = cstr(strTable, nameOff, strSize - nameOff);
      if (Buffer.byteLength(candidate) < 128) name = candidate;
    }
    if (type === 0x1008 || name === 'app/playgo-chunk.dat') playgoPatch = true;
    if (type === 0x0407 || type === 0x0408 || name === 'target-deltainfo.dat' || name === 'origin-deltainfo.dat') deltaPatch = true;

    if ((type === 0x2000 || name === 'param.json') && dataSize > 0 && dataSize < 262144) {
      const jb = memSlice(data, cnt + dataOff, dataSize);
      if (jb) {
        const json = DECODER.decode(jb);
        if (json.includes('"applicationDrmType"') || json.includes('"applicationCategoryType"') ||
            json.includes('"contentBadgeType"')) baseMetadata = true;
        const tid = jsonExtractKey(json, 'titleId');
        if (tid !== null) out.title_id = tid.slice(0, 31);
        const tname = jsonExtractKey(json, 'titleName');
        if (tname !== null) out.title_name = tname;
        const cat = jsonExtractKey(json, 'category');
        if (cat !== null && !out.category) out.category = cat.slice(0, 15);
        const ver = jsonExtractKey(json, 'contentVersion') ?? jsonExtractKey(json, 'appVersion') ?? jsonExtractKey(json, 'version');
        if (ver) out.app_version = jsonVersion(ver);
      }
    }
    if ((type === 0x1000 || name === 'param.sfo') && dataSize > 0 && dataSize < 262144) {
      const sb = memSlice(data, cnt + dataOff, dataSize);
      if (sb) {
        const sfo = parseSfo(sb);
        if (sfo.category && !out.category) {
          sfoCategory = true;
          out.category = sfo.category.slice(0, 15);
        }
        if (!out.title_id && sfo.title_id) out.title_id = sfo.title_id;
        if (!out.title_name && sfo.title) out.title_name = sfo.title;
        if (!out.app_version && sfo.version) out.app_version = sfo.version;
      }
    }
  }

  const deltaType = (cntType & 0xff) === 0x1e || (cntType & 0xff000000) >>> 0 === 0x41000000;
  const contentFlags = cntHdr.readUInt32BE(0x78);
  const cat = out.category;
  const baseCat = cat.startsWith('gd') || cat.startsWith('bd') || cat.startsWith('gc') || cat.startsWith('wt');
  if (isLih || (contentFlags & 0x40100000) !== 0 || playgoPatch || deltaPatch || deltaType || cat.startsWith('gp')) {
    out.pkg_type = 'update';
  } else if (cat.startsWith('ac') || cat.startsWith('al') || cat === 'addcont') {
    out.pkg_type = 'dlc';
  } else if (sfoCategory && baseCat) {
    out.pkg_type = 'base';
  } else if ((cntType & 0xff) === 1 && !baseMetadata) {
    out.pkg_type = 'dlc';
  } else {
    out.pkg_type = 'base';
  }

  if (!out.title_id && contentId) {
    const match = /-([^_]*)_/.exec(contentId);
    if (match && match[1].length < 32) out.title_id = match[1];
  }
  if (!out.title_name) out.title_name = out.title_id || 'Unknown Package';
  return out;
}
