// Games for a PS4 through the FTP server of its homebrew enabler (GoldHEN,
// port 2121 by default). Nothing on the console installs what arrives by FTP, so
// a package is copied to /data/pkg, the folder GoldHEN's Package Installer reads,
// and installing it from there is done on the console.
//
// Only a PS4 is accepted: a PS5 (ftpsrv, same port) or any other FTP server
// is told apart by the format of a system library, see identify().
import fs from 'node:fs';
import { FtpClient, FtpError } from '../trophies/ftp.js';
import { chunks, uploadName } from '../switch/dbi.js';

export const PS4_FTP_PORT = 2121;
export const PACKAGE_DIR = '/data/pkg';
export const OPEN_FTP = 'Turn on the FTP server on the PS4 (GoldHEN > Server Settings).';

// Signed executables start with a different magic on each console generation.
const SELF_PS4 = '4f153d1d';
const SELF_PS5 = '5414f5ee';
const ELF = '7f454c46'; // the server decrypts on the way out
const SYSTEM_LIBRARIES = ['/system/common/lib/libkernel.sprx', '/system/common/lib/libSceLibcInternal.sprx'];
const VOLUMES = ['', '/mnt/ext0', '/mnt/ext1'];

// Whether a size reported by the console is `size`. GoldHEN's SIZE reply keeps
// only the low 32 bits, so a whole 85 GB package shows up as 3.7 GB.
const WRAP = 2 ** 32;
export function sameSize(reported, size) {
  if (reported === null || reported === undefined) return false;
  return reported === size || (size >= 2 ** 31 && reported < WRAP && ((reported % WRAP) + WRAP) % WRAP === size % WRAP);
}

export class NotPs4Error extends Error {
  notPs4 = true;
}

const newClient = (timeout) => new FtpClient({ timeout, hint: OPEN_FTP });

// First bytes of a system library, '' when there is none to read. Read whole:
// some servers keep sending after a transfer is cut short.
async function libraryMagic(client) {
  for (const file of SYSTEM_LIBRARIES) {
    try {
      const data = await client.read(file);
      if (data.length >= 4) return data.toString('hex', 0, 4);
    } catch (error) {
      if (!(error instanceof FtpError) || error.unreachable) throw error;
    }
  }
  return '';
}

// Throws NotPs4Error unless the connected console is a PS4.
export async function identify(client) {
  // ftpsrv decrypts by default, for this connection only; ask for the files as
  // they are. Other servers don't know the command.
  const raw = await client.send('SELF');
  if (raw.code < 400 && /enabled/i.test(raw.text)) await client.send('SELF');
  let magic = await libraryMagic(client);
  if (magic === ELF) {
    // GoldHEN's own switch for decryption. It is put back as it was.
    const reply = await client.send('DECRYPT');
    if (reply.code < 400) {
      try {
        if (/disabled/i.test(reply.text)) magic = await libraryMagic(client);
      } finally {
        await client.send('DECRYPT');
      }
    }
  }
  if (magic === SELF_PS4) return;
  if (magic === SELF_PS5) throw new NotPs4Error('This is a PS5. Only a PS4 can be added here: register a PS5 as PlayStation 5.');
  if (!/ps5/i.test(client.greeting) && /ps4|goldhen/i.test(client.greeting)) return;
  throw new NotPs4Error('This FTP server does not look like a PS4. Only PS4 consoles are accepted.');
}

// Whether a PS4 answers. `verified`: it was identified before, a sign of life is enough.
export async function probePs4(host, port, { timeout = 6000, verified = false } = {}) {
  const client = newClient(timeout);
  try {
    await client.connect(host, port);
    if (!verified) await identify(client);
    return { online: true };
  } catch (error) {
    return { online: false, error: error.message, ...(error.notPs4 ? { wrongConsole: true } : {}) };
  } finally {
    await client.close();
  }
}

// Where a package ends up once installed, on the internal or an external drive.
export function installedPaths(pkg) {
  const title = pkg.title_id;
  if (!/^[A-Z]{4}\d{5}$/.test(title || '')) return [];
  const label = String(pkg.content_id || '').slice(-16);
  const file = pkg.pkg_type === 'base' ? `/user/app/${title}/app.pkg`
    : pkg.pkg_type === 'update' ? `/user/patch/${title}/patch.pkg`
    : pkg.pkg_type === 'dlc' && /^[A-Z0-9_]{16}$/i.test(label) ? `/user/addcont/${title}/${label}/ac.pkg` : '';
  return file ? VOLUMES.map((volume) => volume + file) : [];
}

// Sizes of the files that exist among `paths` (a Set): Map path -> bytes.
export async function lookUp(host, port, paths) {
  const client = newClient(10000);
  try {
    await client.connect(host, port);
    const missing = [];
    for (const volume of VOLUMES) if (volume && !await client.enter(volume)) missing.push(`${volume}/`);
    const found = new Map();
    for (const file of paths) {
      if (missing.some((volume) => file.startsWith(volume))) continue;
      const size = await client.size(file);
      if (size !== null) found.set(file, size);
    }
    return found;
  } finally {
    await client.close();
  }
}

const CHECKING = { phase: 'checking', consoleState: '', consoleJobId: 0, sessionId: '', queueAhead: 0, prompt: '', progress: 0, downloadedBytes: 0, sentBytes: 0 };

// One package to one PS4. Same shape as DirectInstall (installs/transfer.js).
// The result names the file on the console: { outcome, error, file }.
export class Ps4Copy {
  owner = '';
  #console;
  #pkg;
  #onUpdate;
  #client = null;
  #canceled = false;
  #state = { ...CHECKING };

  constructor({ console_, pkg, onUpdate = () => {} }) {
    this.#console = console_;
    this.#pkg = pkg;
    this.#onUpdate = onUpdate;
  }

  #update(patch) {
    Object.assign(this.#state, patch);
    this.#onUpdate({ ...this.#state });
  }

  cancel() {
    if (this.#canceled) return;
    this.#canceled = true;
    this.#update({ phase: 'canceling' });
    this.#client?.drop();
  }

  async #connect() {
    const client = newClient(15000);
    this.#client = client;
    await client.connect(this.#console.host, this.#console.port);
    if (this.#canceled) client.drop();
    return client;
  }

  // The name to use in the folder. A file of the same name and size is this
  // package, copied before; one of another size belongs to somebody else.
  async #place(client, size) {
    const name = uploadName(this.#pkg.filename);
    const stem = name.replace(/\.pkg$/i, '');
    for (let n = 1; n <= 50; n++) {
      const file = `${PACKAGE_DIR}/${stem}${n > 1 ? ` (${n})` : ''}.pkg`;
      const existing = await client.size(file);
      if (existing === null || sameSize(existing, size)) return { file, present: existing !== null };
    }
    throw new Error(`Too many files named ${name} in ${PACKAGE_DIR} on the PS4`);
  }

  // What an interrupted copy left takes room on the console.
  async #discard(file) {
    const client = newClient(5000);
    try {
      await client.connect(this.#console.host, this.#console.port);
      await client.remove(file);
    } catch {} finally {
      await client.close();
    }
  }

  async run() {
    let handle = null;
    let partial = '';
    try {
      handle = await fs.promises.open(this.#pkg.path, 'r');
      const { size } = await handle.stat();
      if (size !== this.#pkg.file_size) throw new Error('The file changed since it was scanned. Rescan the library and try again.');
      if (this.#canceled) return { outcome: 'canceled', error: '' };
      const client = await this.#connect();
      await identify(client);
      if (!await client.enter(PACKAGE_DIR)) await client.makeDirectory(PACKAGE_DIR);
      const { file, present } = await this.#place(client, size);
      if (!present) {
        // Under another name until it is whole, so the console never offers half a package.
        partial = `${file}.part`;
        this.#update({ phase: 'installing' });
        await client.store(partial, chunks(handle, size, () => this.#canceled), {
          onSent: (bytes) => this.#update({ sentBytes: bytes, downloadedBytes: bytes, progress: size ? Math.min(99.9, (bytes / size) * 100) : 0 }),
          onFinishing: () => this.#update({ prompt: 'Finishing copy' }),
        });
        if (this.#canceled) throw new Error('canceled');
        // The server confirms uploads even when the drive filled up on the way.
        const saved = await client.size(partial);
        if (!sameSize(saved, size)) throw new Error('The PS4 did not keep the whole package. Its storage is probably full.');
        await client.rename(partial, file);
        partial = '';
      }
      return { outcome: 'completed', error: '', file };
    } catch (error) {
      this.#client?.drop();
      if (partial) await this.#discard(partial);
      if (this.#canceled) return { outcome: 'canceled', error: '' };
      return { outcome: 'failed', error: error.code === 'ENOENT' ? 'The package file is missing' : error.message || 'Copy failed' };
    } finally {
      await handle?.close().catch(() => {});
      await this.#client?.close();
    }
  }
}
