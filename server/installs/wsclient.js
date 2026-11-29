// Minimal WebSocket client (RFC 6455) for the Direct Install upload socket.
//
// Node's built-in WebSocket masks every outgoing message byte by byte in
// JavaScript, which costs several milliseconds of event-loop time per 1 MiB
// segment and caps an upload well below what a small NAS could otherwise push.
// This client writes each segment to the TCP socket as it is, with no per-byte
// work and no copy.
//
// It does so with an all-zero masking key. Masking exists to keep scripts in a
// browser from forging requests through caching proxies; this is a
// server-to-console link on a local network with neither, and XOR with zero
// leaves the payload unchanged while the frame stays a valid masked frame.
// (The widely used `ws` package applies the same shortcut for zero keys.)
//
// The surface mirrors the browser API closely enough for the upload code:
// onopen / onmessage({ data }) / onerror / onclose({ code }), send(), close(),
// readyState and bufferedAmount. Text messages only on the way in.
import net from 'node:net';
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_INCOMING = 1024 * 1024; // the console only sends small JSON messages
const ZERO_MASK = Buffer.alloc(4);

export class UploadSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = UploadSocket.CONNECTING;
  onopen = null;
  onmessage = null;
  onerror = null;
  onclose = null;

  #socket;
  #key = crypto.randomBytes(16).toString('base64');
  #pending = [];      // unparsed incoming chunks
  #pendingBytes = 0;
  #handshake = true;
  #fragments = null;  // { opcode, chunks, size } while a fragmented message is open
  #closeCode = 1006;
  #closeSent = false;
  #delivered = 0;     // messages handed to onmessage while parsing the current chunk
  #wrote = false;     // whether anything was written while parsing the current chunk

  constructor(url) {
    const target = new URL(url);
    if (target.protocol !== 'ws:') throw new Error(`Unsupported upload socket URL: ${url}`);
    const host = target.hostname.replace(/^\[|\]$/g, '');
    const port = Number(target.port) || 80;
    const socket = net.connect({ host, port });
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.on('connect', () => {
      socket.write([
        `GET ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${target.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${this.#key}`,
        'Sec-WebSocket-Version: 13',
        '', '',
      ].join('\r\n'));
    });
    socket.on('data', (chunk) => this.#receive(chunk));
    socket.on('error', (error) => {
      if (this.readyState === UploadSocket.CLOSED) return;
      this.onerror?.({ error, message: error.message });
    });
    socket.on('close', () => {
      if (this.readyState === UploadSocket.CLOSED) return;
      this.readyState = UploadSocket.CLOSED;
      this.onclose?.({ code: this.#closeCode });
    });
  }

  get bufferedAmount() {
    return this.#socket.writableLength;
  }

  #fail(message) {
    if (this.readyState === UploadSocket.CLOSED) return;
    this.onerror?.({ error: new Error(message), message });
    this.#socket.destroy();
  }

  #take(count) {
    // Joins just enough queued chunks to hand back `count` bytes.
    let head = this.#pending[0];
    if (head.length < count) {
      head = Buffer.concat(this.#pending);
      this.#pending = [head];
    }
    const taken = head.subarray(0, count);
    if (head.length === count) this.#pending.shift();
    else this.#pending[0] = head.subarray(count);
    this.#pendingBytes -= count;
    return taken;
  }

  #peek(count) {
    let head = this.#pending[0];
    if (head.length < count) {
      head = Buffer.concat(this.#pending);
      this.#pending = [head];
    }
    return head;
  }

  #receive(chunk) {
    this.#pending.push(chunk);
    this.#pendingBytes += chunk.length;
    if (this.#handshake && !this.#finishHandshake()) return;
    this.#delivered = 0;
    this.#wrote = false;
    while (this.readyState !== UploadSocket.CLOSED && this.#parseFrame()) { /* drain */ }
    // The console writes its small replies (ack, then seek) without TCP_NODELAY,
    // so the second one waits until we acknowledge the first, and an idle
    // receiver delays that acknowledgement by tens of milliseconds. When a
    // message arrived and we had nothing to send back, an unsolicited pong
    // (allowed by RFC 6455, ignored by the console) carries the TCP ACK at once.
    if (this.#delivered && !this.#wrote && this.readyState === UploadSocket.OPEN) this.#write(0xa, ZERO_MASK.subarray(0, 0));
  }

  #finishHandshake() {
    const head = this.#peek(this.#pendingBytes);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) {
      if (head.length > 16384) this.#fail('Upload socket handshake is too long');
      return false;
    }
    const text = this.#take(end + 4).toString('latin1');
    const [statusLine, ...lines] = text.split('\r\n');
    const headers = new Map();
    for (const line of lines) {
      const colon = line.indexOf(':');
      if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
    }
    const expected = crypto.createHash('sha1').update(this.#key + GUID).digest('base64');
    if (!/^HTTP\/1\.1 101\b/.test(statusLine) || headers.get('sec-websocket-accept') !== expected) {
      this.#fail(`Upload socket refused the connection (${statusLine.slice(0, 60)})`);
      return false;
    }
    this.#handshake = false;
    this.readyState = UploadSocket.OPEN;
    this.onopen?.({});
    return true;
  }

  // Parses one frame if it is complete. Returns false when more bytes are needed.
  #parseFrame() {
    if (this.#pendingBytes < 2) return false;
    const start = this.#peek(Math.min(this.#pendingBytes, 14));
    const fin = (start[0] & 0x80) !== 0;
    const opcode = start[0] & 0x0f;
    const masked = (start[1] & 0x80) !== 0;
    let length = start[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (start.length < 4) return false;
      length = start.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (start.length < 10) return false;
      const high = start.readUInt32BE(2);
      length = high * 2 ** 32 + start.readUInt32BE(6);
      offset = 10;
    }
    if (start[0] & 0x70 || length > MAX_INCOMING) {
      this.#fail('Upload socket protocol error');
      return false;
    }
    const total = offset + (masked ? 4 : 0) + length;
    if (this.#pendingBytes < total) return false;
    const frame = this.#take(total);
    let payload = frame.subarray(offset + (masked ? 4 : 0));
    if (masked) {
      const key = frame.subarray(offset, offset + 4);
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
    }

    if (opcode === 0x8) {
      this.#closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this.#sendClose(this.#closeCode === 1005 ? 1000 : this.#closeCode);
      this.#socket.end();
      return false;
    }
    if (opcode === 0x9) {
      this.#write(0xa, payload);
      return true;
    }
    if (opcode === 0xa) return true;

    if (opcode === 0x0) {
      if (!this.#fragments) {
        this.#fail('Upload socket protocol error');
        return false;
      }
      this.#fragments.chunks.push(payload);
      this.#fragments.size += payload.length;
    } else if (opcode === 0x1 || opcode === 0x2) {
      this.#fragments = { opcode, chunks: [payload], size: payload.length };
    } else {
      this.#fail('Upload socket protocol error');
      return false;
    }
    if (this.#fragments.size > MAX_INCOMING) {
      this.#fail('Upload socket protocol error');
      return false;
    }
    if (fin) {
      const message = this.#fragments;
      this.#fragments = null;
      const data = message.chunks.length === 1 ? message.chunks[0] : Buffer.concat(message.chunks);
      this.#delivered++;
      this.onmessage?.({ data: message.opcode === 0x1 ? data.toString('utf8') : data });
    }
    return true;
  }

  #write(opcode, payload) {
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.allocUnsafe(6);
      header[1] = 0x80 | length;
    } else if (length < 65536) {
      header = Buffer.allocUnsafe(8);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.allocUnsafe(14);
      header[1] = 0x80 | 127;
      header.writeUInt32BE(Math.floor(length / 2 ** 32), 2);
      header.writeUInt32BE(length >>> 0, 6);
    }
    header[0] = 0x80 | opcode;
    ZERO_MASK.copy(header, header.length - 4);
    this.#wrote = true;
    const socket = this.#socket;
    socket.cork();
    socket.write(header);
    if (length) socket.write(payload);
    socket.uncork();
  }

  send(data) {
    if (this.readyState !== UploadSocket.OPEN) throw new Error('Upload socket is not open');
    if (typeof data === 'string') this.#write(0x1, Buffer.from(data, 'utf8'));
    else this.#write(0x2, Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  #sendClose(code) {
    if (this.#closeSent || this.#socket.destroyed) return;
    this.#closeSent = true;
    const payload = Buffer.allocUnsafe(2);
    payload.writeUInt16BE(code, 0);
    try { this.#write(0x8, payload); } catch {}
  }

  close(code = 1000) {
    if (this.readyState === UploadSocket.CLOSED || this.readyState === UploadSocket.CLOSING) return;
    const wasOpen = this.readyState === UploadSocket.OPEN;
    this.readyState = UploadSocket.CLOSING;
    this.#closeCode = code;
    if (wasOpen) {
      this.#sendClose(code);
      this.#socket.end();
      // Do not wait forever for the peer's half of the closing handshake.
      setTimeout(() => this.#socket.destroy(), 2000).unref();
    } else {
      this.#socket.destroy();
    }
  }
}
