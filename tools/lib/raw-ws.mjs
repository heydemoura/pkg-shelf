// SPDX-License-Identifier: GPL-3.0-or-later
//
// Minimal RFC 6455 client on a raw TCP socket. Tests use it instead of the
// built-in WebSocket when they need to control framing exactly: fragments,
// unmasked frames, reserved bits, pings in the middle of a message, abrupt
// disconnects.

import net from 'node:net';
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export class RawWs {
  /**
   * Connect and perform the opening handshake. Resolves even when the server
   * refuses the upgrade; inspect `statusLine` in that case.
   */
  static connect(port, { host = '127.0.0.1', requestPath = '/ws/upload', headers = '' } = {}) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, host);
      const client = new RawWs(socket);
      const key = crypto.randomBytes(16).toString('base64');
      let head = Buffer.alloc(0);
      const onData = (chunk) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        socket.off('data', onData);
        client.statusLine = head.subarray(0, head.indexOf('\r\n')).toString();
        if (client.statusLine.includes(' 101 ')) {
          const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
          if (!head.toString('latin1').includes(`Sec-WebSocket-Accept: ${accept}`)) {
            reject(new Error('WebSocket handshake: wrong Sec-WebSocket-Accept'));
            return;
          }
          socket.on('data', (data) => client.feed(data));
          client.feed(head.subarray(end + 4));
        }
        resolve(client);
      };
      socket.on('data', onData);
      socket.once('error', reject);
      socket.on('connect', () => {
        socket.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${headers}\r\n`);
      });
    });
  }

  constructor(socket) {
    this.socket = socket;
    this.statusLine = '';
    this.buffer = Buffer.alloc(0);
    this.frames = [];
    this.waiters = [];
    this.isClosed = false;
    /** Resolves when the TCP connection is gone. */
    this.closed = new Promise((resolve) => {
      socket.on('close', () => {
        this.isClosed = true;
        resolve();
        this.flush();
      });
    });
    socket.on('error', () => {});
  }

  feed(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      if (this.buffer.length < 2) break;
      let length = this.buffer[1] & 0x7f;
      let header = 2;
      if (length === 126) {
        if (this.buffer.length < 4) break;
        length = this.buffer.readUInt16BE(2);
        header = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) break;
        length = Number(this.buffer.readBigUInt64BE(2));
        header = 10;
      }
      if (this.buffer.length < header + length) break;
      this.frames.push({ opcode: this.buffer[0] & 0x0f, payload: Buffer.from(this.buffer.subarray(header, header + length)) });
      this.buffer = this.buffer.subarray(header + length);
    }
    this.flush();
  }

  flush() {
    while (this.waiters.length && (this.frames.length || this.isClosed)) {
      const waiter = this.waiters.shift();
      if (this.frames.length) waiter.resolve(this.frames.shift());
      else waiter.reject(new Error('socket closed'));
    }
  }

  /** Next frame from the server as { opcode, payload }. Rejects on close or after `timeoutMs`. */
  nextFrame(timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (frame) => { clearTimeout(timer); resolve(frame); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((entry) => entry !== waiter);
        reject(new Error('no frame from the server'));
      }, timeoutMs);
      this.waiters.push(waiter);
      this.flush();
    });
  }

  /** Next text message, parsed as JSON. */
  async next(timeoutMs) {
    const frame = await this.nextFrame(timeoutMs);
    if (frame.opcode !== 1) throw new Error(`expected a text frame, got opcode ${frame.opcode}`);
    return JSON.parse(frame.payload.toString());
  }

  /** Next frame as a printable string; never rejects ("<closed>" / "<nothing>"). */
  async describe(timeoutMs = 3000) {
    try {
      const frame = await this.nextFrame(timeoutMs);
      return frame.opcode === 1 ? frame.payload.toString() : `<frame ${frame.opcode} ${frame.payload.toString()}>`;
    } catch (error) {
      return error.message === 'socket closed' ? '<closed>' : '<nothing>';
    }
  }

  sendFrame(opcode, payload = Buffer.alloc(0), { fin = true, mask = true } = {}) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const n = data.length;
    const lengthBytes = n < 126 ? 0 : n <= 65535 ? 2 : 8;
    const head = Buffer.alloc(2 + lengthBytes + (mask ? 4 : 0));
    head[0] = (fin ? 0x80 : 0) | opcode;
    head[1] = (mask ? 0x80 : 0) | (n < 126 ? n : n <= 65535 ? 126 : 127);
    if (lengthBytes === 2) head.writeUInt16BE(n, 2);
    if (lengthBytes === 8) head.writeBigUInt64BE(BigInt(n), 2);
    const body = Buffer.from(data);
    if (mask) {
      const key = crypto.randomBytes(4);
      key.copy(head, 2 + lengthBytes);
      for (let i = 0; i < n; i++) body[i] ^= key[i % 4];
    }
    this.socket.write(Buffer.concat([head, body]));
  }

  /** Send a text message (objects are JSON-encoded). */
  send(message) {
    this.sendFrame(1, typeof message === 'string' ? message : JSON.stringify(message));
  }

  /** Send a binary message, optionally split into continuation frames. */
  sendBinary(data, fragments = 1) {
    if (fragments <= 1) {
      this.sendFrame(2, data);
      return;
    }
    const step = Math.ceil(data.length / fragments);
    for (let i = 0, at = 0; at < data.length; i++, at += step) {
      this.sendFrame(i === 0 ? 2 : 0, data.subarray(at, Math.min(data.length, at + step)), { fin: at + step >= data.length });
    }
  }

  /** Drop the TCP connection without a closing handshake. */
  destroy() {
    this.socket.destroy();
  }
}
