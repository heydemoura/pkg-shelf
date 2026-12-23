// The console keys that open the metadata inside Switch packages (prod.keys,
// as dumped from the owner's own console with Lockpick_RCM). PKG Shelf ships
// no keys: without this file, Switch packages are listed from their file names.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_KEY_FILE = 1024 * 1024;
export const KEY_AREAS = ['application', 'ocean', 'system'];

export function aesEcbDecrypt(key, data) {
  const cipher = crypto.createDecipheriv('aes-128-ecb', key, null).setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

// "name = hex" lines, as every Switch tool writes them.
export function parseKeyFile(text) {
  const keys = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s*[=,]\s*([0-9A-Fa-f]+)\s*$/.exec(line);
    if (match && match[2].length % 2 === 0) keys.set(match[1].toLowerCase(), Buffer.from(match[2], 'hex'));
  }
  return keys;
}

const generationName = (generation) => generation.toString(16).padStart(2, '0');

export class SwitchKeys {
  #keys;
  #titleKeys;
  #derived = new Map();

  constructor(keys = new Map(), titleKeys = new Map()) {
    this.#keys = keys;
    this.#titleKeys = titleKeys;
    // Changes when the file does, so packages that could not be read are tried again.
    this.fingerprint = keys.size
      ? crypto.createHash('sha256').update([...keys].map(([name, key]) => `${name}=${key.toString('hex')}`).sort().join('\n')).digest('hex').slice(0, 16)
      : '';
  }

  get headerKey() {
    const key = this.#keys.get('header_key');
    return key?.length === 32 ? key : null;
  }

  get usable() { return Boolean(this.headerKey); }

  // Highest key generation present: newer firmware encrypts with newer ones.
  get generation() {
    let highest = -1;
    for (const name of this.#keys.keys()) {
      const match = /^(?:master_key|key_area_key_application)_([0-9a-f]{2})$/.exec(name);
      if (match) highest = Math.max(highest, Number.parseInt(match[1], 16));
    }
    return highest;
  }

  #get(name, derive) {
    const key = this.#keys.get(name) || this.#derived.get(name);
    if (key?.length === 16) return key;
    const made = derive();
    if (made) this.#derived.set(name, made);
    return made;
  }

  keyAreaKey(index, generation) {
    const area = KEY_AREAS[index];
    if (!area) return null;
    return this.#get(`key_area_key_${area}_${generationName(generation)}`, () => {
      const [master, kekSource, areaSource, keySource] = [`master_key_${generationName(generation)}`, 'aes_kek_generation_source', `key_area_key_${area}_source`, 'aes_key_generation_source']
        .map((name) => this.#keys.get(name));
      if (![master, kekSource, areaSource, keySource].every((key) => key?.length === 16)) return null;
      return aesEcbDecrypt(aesEcbDecrypt(aesEcbDecrypt(master, kekSource), areaSource), keySource);
    });
  }

  titleKek(generation) {
    return this.#get(`titlekek_${generationName(generation)}`, () => {
      const master = this.#keys.get(`master_key_${generationName(generation)}`);
      const source = this.#keys.get('titlekek_source');
      return master?.length === 16 && source?.length === 16 ? aesEcbDecrypt(master, source) : null;
    });
  }

  // Still encrypted with the title kek, like in a ticket.
  titleKey(rightsId) {
    const key = this.#titleKeys.get(rightsId);
    return key?.length === 16 ? key : null;
  }
}

function readKeyFile(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_KEY_FILE) throw new Error('not a key file');
  return parseKeyFile(fs.readFileSync(file, 'utf8'));
}

// Finds and (when the file changed) re-reads the key file.
export class KeyStore {
  #dataDir;
  #configured;
  #stamp = null;
  #keys = new SwitchKeys();
  #state = { found: false, path: '', error: '', generation: -1 };

  // configured(): the path chosen in Settings, on the command line or in the environment.
  constructor({ dataDir, configured = () => '' }) {
    this.#dataDir = dataDir;
    this.#configured = configured;
  }

  candidates() {
    const chosen = this.#configured();
    return chosen ? [chosen] : [path.join(this.#dataDir, 'prod.keys'), path.join(os.homedir(), '.switch', 'prod.keys')];
  }

  load() {
    let file = '';
    let stamp = '';
    for (const candidate of this.candidates()) {
      try {
        const stat = fs.statSync(candidate);
        file = candidate;
        stamp = `${candidate}|${stat.size}|${stat.mtimeMs}`;
        break;
      } catch {}
    }
    if (stamp === this.#stamp) return this.#keys;
    this.#stamp = stamp;
    this.#keys = new SwitchKeys();
    this.#state = { found: false, path: file || this.#configured(), error: '', generation: -1 };
    if (!file) {
      if (this.#configured()) this.#state.error = 'File not found';
      return this.#keys;
    }
    try {
      const keys = readKeyFile(file);
      let titleKeys = new Map();
      try { titleKeys = readKeyFile(path.join(path.dirname(file), 'title.keys')); } catch {}
      const loaded = new SwitchKeys(keys, titleKeys);
      if (!loaded.usable) throw new Error('This file has no header_key, so it cannot open Switch packages');
      this.#keys = loaded;
      this.#state = { found: true, path: file, error: '', generation: loaded.generation };
    } catch (error) {
      this.#state.error = error.code === 'EACCES' ? 'No permission to read this file' : error.message;
    }
    return this.#keys;
  }

  // For the interface: never any key material.
  status() {
    this.load();
    return { ...this.#state };
  }
}
