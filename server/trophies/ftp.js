// Minimal FTP client for the servers consoles run: ftpsrv on a PS5 (port 2121,
// trophies), GoldHEN on a PS4 (port 2121, packages; see ps4/goldhen.js) and DBI
// on a Switch (port 5000, installs; see switch/dbi.js).
//
// Only what those need: anonymous login, passive mode, directory listings with
// MLSD, file reads with RETR, optionally a byte range via REST, and uploads with STOR.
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
  #hint;
  greeting = '';

  // hint: what to do on the console when nothing answers.
  constructor({ timeout = 15000, hint = 'Load ftpsrv on the console.' } = {}) {
    this.#timeout = timeout;
    this.#hint = hint;
  }

  get connected() { return Boolean(this.#socket) && !this.#failure; }

  async connect(host, port) {
    this.#host = host;
    await new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const fail = (error) => {
        socket.destroy();
        const code = error.code || '';
        const unreachable = ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET'].includes(code) || error.message === 'timeout';
        reject(new FtpError(code === 'ECONNREFUSED' ? `No FTP server answers on port ${port}. ${this.#hint}` : `Cannot reach the console's FTP server (${code || error.message})`, { unreachable }));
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
    this.greeting = (await this.#expect([220])).text;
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

  #nextLine(timeout = this.#timeout) {
    if (this.#lines.length) return Promise.resolve(this.#lines.shift());
    if (this.#failure) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting = null;
        reject(new FtpError('The console\'s FTP server stopped answering', { unreachable: true }));
      }, timeout);
      this.#waiting = (line) => {
        clearTimeout(timer);
        if (line === null) reject(this.#failure);
        else resolve(line);
      };
    });
  }

  // Reads one reply, joining multi-line replies ("211-..." up to "211 ...").
  async #reply(timeout) {
    const first = await this.#nextLine(timeout);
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

  // A command that takes no data, for what one server knows and others may not.
  send(line) {
    return this.#command(line);
  }

  async #done(line) {
    const reply = await this.#command(line);
    if (reply.code >= 400) throw new FtpError(`FTP: ${reply.text || reply.code}`, { code: reply.code });
    return reply;
  }

  // Whether `path` is a directory (it becomes the current one).
  async enter(path) {
    return (await this.#command(`CWD ${path}`)).code < 400;
  }

  // Bytes in a file as the server tells it, or null when it doesn't exist.
  // GoldHEN's counts in 32 bits: see sameSize() in ps4/goldhen.js.
  async size(path) {
    const reply = await this.#command(`SIZE ${path}`);
    if (reply.code === 213 && /^-?\d+/.test(reply.text)) return Number.parseInt(reply.text, 10);
    if (reply.code === 550) return null;
    throw new FtpError(`FTP: ${reply.text || reply.code}`, { code: reply.code });
  }

  makeDirectory(path) { return this.#done(`MKD ${path}`); }
  remove(path) { return this.#done(`DELE ${path}`); }

  async rename(from, to) {
    await this.#done(`RNFR ${from}`);
    await this.#done(`RNTO ${to}`);
  }

  // Answers whether the server is still there.
  async ping() {
    const reply = await this.#command('NOOP');
    return reply.code < 500 || reply.code === 500 || reply.code === 502; // unknown command: alive too
  }

  // Uploads `source` (an async iterable of Buffers). Resolves once the server
  // confirms the file. onSent(bytes) counts what left this machine.
  async store(name, source, { onSent = () => {}, onFinishing = () => {}, stallMs = 120000, finishMs = 600000 } = {}) {
    const data = await this.#openData();
    data.setTimeout(stallMs);
    let broken = null;
    data.on('error', (error) => { broken ||= error; });
    data.on('close', () => { broken ||= new Error('the console closed the data connection'); });
    const settled = () => new Promise((resolve) => {
      if (broken) return resolve();
      const done = () => { data.off('drain', done); data.off('close', done); resolve(); };
      data.on('drain', done);
      data.on('close', done);
    });
    // A refusal can arrive while bytes still flow; it explains the broken connection.
    const refusal = async () => {
      const reply = await this.#reply(3000).catch(() => null);
      return new FtpError(reply && reply.code >= 400 ? `FTP: ${reply.text || reply.code}` : `The upload was interrupted (${broken.message})`, { code: reply?.code || 0, unreachable: !reply });
    };
    try {
      const opening = await this.#command(`STOR ${name}`);
      if (opening.code >= 400) throw new FtpError(`FTP: ${opening.text}`, { code: opening.code });
      const report = () => onSent(data.bytesWritten - data.writableLength);
      for await (const chunk of source) {
        if (broken || this.#failure) break;
        if (!data.write(chunk)) await settled();
        report();
      }
      if (!broken && !this.#failure) {
        await new Promise((resolve) => {
          data.once('close', resolve);
          data.end(() => { report(); resolve(); });
        });
      }
      if (broken && data.writableFinished) broken = null; // closed by both sides, as it should
      if (this.#failure) throw this.#failure;
      if (broken) throw await refusal();
      onFinishing();
      const closing = await this.#reply(finishMs);
      if (closing.code >= 400) throw new FtpError(`FTP: ${closing.text || closing.code}`, { code: closing.code });
    } finally {
      data.destroy();
    }
  }

  // Ends at once, without QUIT: DBI leaves its FTP mode when it gets one.
  drop(reason = 'FTP connection closed') {
    this.#abort(new FtpError(reason, { unreachable: true }));
    this.#socket?.destroy();
    this.#socket = null;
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
