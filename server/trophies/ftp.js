// Minimal read-only FTP client for the console's FTP server (ftpsrv, port 2121).
//
// Only what trophy collection needs: anonymous login, passive mode, directory
// listings with MLSD and file reads with RETR, optionally a byte range via REST.
// Quirks of ftpsrv handled here:
//   - MLSD ignores a path argument and lists the current directory, so every
//     listing changes directory first;
//   - stopping a transfer early (a byte range) makes it answer 550 "Broken pipe",
//     which is expected and not an error.
import net from 'node:net';

const MAX_READ = 64 * 1024 * 1024;

export class FtpError extends Error {
  constructor(message, { code = 0, unreachable = false } = {}) {
    super(message);
    this.code = code;
    this.unreachable = unreachable;
  }
}

export class FtpClient {
  #socket = null;
  #host;
  #timeout;
  #buffer = '';
  #lines = [];        // complete reply lines not yet consumed
  #waiting = null;    // resolver for the next line
  #failure = null;

  constructor({ timeout = 15000 } = {}) {
    this.#timeout = timeout;
  }

  async connect(host, port) {
    this.#host = host;
    await new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const fail = (error) => {
        socket.destroy();
        const code = error.code || '';
        const unreachable = ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET'].includes(code) || error.message === 'timeout';
        reject(new FtpError(code === 'ECONNREFUSED' ? `No FTP server answers on port ${port}. Load ftpsrv on the console.` : `Cannot reach the console's FTP server (${code || error.message})`, { unreachable }));
      };
      socket.setTimeout(this.#timeout, () => fail(new Error('timeout')));
      socket.once('error', fail);
      socket.once('connect', () => {
        socket.off('error', fail);
        socket.setTimeout(0);
        this.#socket = socket;
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => this.#receive(chunk));
        socket.on('error', (error) => this.#abort(new FtpError(`FTP connection failed: ${error.message}`, { unreachable: true })));
        socket.on('close', () => this.#abort(new FtpError('FTP connection closed', { unreachable: true })));
        resolve();
      });
    });
    await this.#expect([220]);
    const user = await this.#command('USER anonymous');
    if (user.code === 331) await this.#command('PASS pkg-shelf@', [230, 202]);
    else if (user.code !== 230) throw new FtpError(`FTP login refused: ${user.text}`, { code: user.code });
    await this.#command('TYPE I', [200]);
  }

  #receive(chunk) {
    this.#buffer += chunk;
    let index;
    while ((index = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, index).replace(/\r$/, '');
      this.#buffer = this.#buffer.slice(index + 1);
      if (this.#waiting) {
        const resolve = this.#waiting;
        this.#waiting = null;
        resolve(line);
      } else {
        this.#lines.push(line);
      }
    }
  }

  #abort(error) {
    if (this.#failure) return;
    this.#failure = error;
    if (this.#waiting) {
      const resolve = this.#waiting;
      this.#waiting = null;
      resolve(null);
    }
  }

  #nextLine() {
    if (this.#lines.length) return Promise.resolve(this.#lines.shift());
    if (this.#failure) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting = null;
        reject(new FtpError('The console\'s FTP server stopped answering', { unreachable: true }));
      }, this.#timeout);
      this.#waiting = (line) => {
        clearTimeout(timer);
        if (line === null) reject(this.#failure);
        else resolve(line);
      };
    });
  }

  // Reads one reply, joining multi-line replies ("211-..." up to "211 ...").
  async #reply() {
    const first = await this.#nextLine();
    const match = /^(\d{3})([ -])(.*)$/.exec(first);
    if (!match) throw new FtpError(`Unexpected FTP reply: ${first.slice(0, 80)}`);
    let text = match[3];
    if (match[2] === '-') {
      for (;;) {
        const line = await this.#nextLine();
        if (line.startsWith(`${match[1]} `)) break;
        text += `\n${line}`;
      }
    }
    return { code: Number(match[1]), text };
  }

  async #expect(codes) {
    const reply = await this.#reply();
    if (!codes.includes(reply.code)) throw new FtpError(`FTP: ${reply.text || reply.code}`, { code: reply.code });
    return reply;
  }

  async #command(line, codes) {
    if (this.#failure) throw this.#failure;
    this.#socket.write(`${line}\r\n`);
    return codes ? this.#expect(codes) : this.#reply();
  }

  async #openData() {
    const reply = await this.#command('PASV', [227]);
    const numbers = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(reply.text);
    if (!numbers) throw new FtpError(`Unexpected passive mode reply: ${reply.text}`);
    const port = Number(numbers[5]) * 256 + Number(numbers[6]);
    // The control connection's address is used: the console may report another one.
    return new Promise((resolve, reject) => {
      const data = net.connect({ host: this.#host, port });
      data.setTimeout(this.#timeout, () => data.destroy(new Error('data connection timed out')));
      data.once('connect', () => resolve(data));
      data.once('error', (error) => reject(new FtpError(`FTP data connection failed: ${error.message}`, { unreachable: true })));
    });
  }

  // Runs a transfer command and collects up to `limit` bytes of its data.
  async #transfer(line, { limit = MAX_READ, rest = 0 } = {}) {
    if (rest > 0) await this.#command(`REST ${rest}`, [350]);
    const data = await this.#openData();
    const chunks = [];
    let received = 0;
    let truncated = false;
    const done = new Promise((resolve, reject) => {
      data.on('data', (chunk) => {
        if (truncated) return;
        const room = limit - received;
        if (chunk.length >= room) {
          chunks.push(chunk.subarray(0, room));
          received += room;
          truncated = true;
          data.destroy();
          resolve();
          return;
        }
        chunks.push(chunk);
        received += chunk.length;
      });
      data.once('end', resolve);
      data.once('close', resolve);
      data.once('error', (error) => (truncated ? resolve() : reject(new FtpError(`FTP transfer failed: ${error.message}`, { unreachable: true }))));
    });
    const opening = await this.#command(line);
    if (opening.code >= 400) {
      data.destroy();
      throw new FtpError(`FTP: ${opening.text}`, { code: opening.code });
    }
    await done;
    // 226 when complete; ftpsrv answers 4xx/5xx ("Broken pipe") after an early stop.
    const closing = await this.#reply();
    if (!truncated && closing.code >= 400) throw new FtpError(`FTP: ${closing.text}`, { code: closing.code });
    return Buffer.concat(chunks, received);
  }

  // Directory entries as { name, type: 'file'|'dir', size, modified (ms) }.
  async list(path) {
    await this.#command(`CWD ${path}`, [250]);
    const raw = await this.#transfer('MLSD', { limit: 8 * 1024 * 1024 });
    const entries = [];
    for (const line of raw.toString('utf8').split(/\r?\n/)) {
      const split = line.indexOf('; ');
      if (split < 0) continue;
      const name = line.slice(split + 2);
      if (name === '.' || name === '..') continue;
      const facts = Object.fromEntries(line.slice(0, split).split(';').filter(Boolean).map((fact) => {
        const at = fact.indexOf('=');
        return [fact.slice(0, at).toLowerCase(), fact.slice(at + 1)];
      }));
      const stamp = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(facts.modify || '');
      entries.push({
        name,
        type: facts.type === 'dir' ? 'dir' : facts.type === 'file' ? 'file' : facts.type || 'unknown',
        size: Number(facts.size) || 0,
        modified: stamp ? Date.UTC(+stamp[1], stamp[2] - 1, +stamp[3], +stamp[4], +stamp[5], +stamp[6]) : 0,
      });
    }
    return entries;
  }

  // Whole file, or `length` bytes from `offset`.
  read(path, { offset = 0, length } = {}) {
    if (length === 0) return Promise.resolve(Buffer.alloc(0));
    return this.#transfer(`RETR ${path}`, { rest: offset, limit: length ?? MAX_READ });
  }

  async close() {
    if (!this.#socket) return;
    try {
      if (!this.#failure) {
        this.#socket.write('QUIT\r\n');
        await Promise.race([this.#reply(), new Promise((resolve) => setTimeout(resolve, 500))]);
      }
    } catch {}
    this.#socket.destroy();
    this.#socket = null;
  }
}
