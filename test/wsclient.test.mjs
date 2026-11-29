// The upload socket: framing, handshake checks and the immediate-ACK nudge,
// exercised against a bare TCP server that speaks just enough RFC 6455.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { UploadSocket } from '../server/installs/wsclient.js';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function serverFrame(opcode, payload, { fin = true } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = body.length < 126 ? Buffer.from([0, body.length])
    : body.length < 65536 ? Buffer.from([0, 126, body.length >> 8, body.length & 255])
    : Buffer.concat([Buffer.from([0, 127, 0, 0, 0, 0]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(body.length); return b; })()]);
  header[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([header, body]);
}

// Decodes client frames from a byte stream: [{ opcode, masked, key, payload }].
function decodeClientFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let length = buffer[offset + 1] & 0x7f;
    let cursor = offset + 2;
    if (length === 126) { length = buffer.readUInt16BE(cursor); cursor += 2; }
    else if (length === 127) { length = buffer.readUInt32BE(cursor) * 2 ** 32 + buffer.readUInt32BE(cursor + 4); cursor += 8; }
    const key = masked ? buffer.subarray(cursor, cursor + 4) : null;
    if (masked) cursor += 4;
    if (buffer.length < cursor + length) break;
    frames.push({ opcode, masked, key, payload: buffer.subarray(cursor, cursor + length), fin: (buffer[offset] & 0x80) !== 0 });
    offset = cursor + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

async function startPeer(t, { accept = (key) => crypto.createHash('sha1').update(key + GUID).digest('base64'), status = '101 Switching Protocols' } = {}) {
  const peer = { received: Buffer.alloc(0), frames: [], socket: null, request: '' };
  const server = net.createServer((socket) => {
    peer.socket = socket;
    let handshaken = false;
    let pending = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      if (!handshaken) {
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) return;
        peer.request = pending.subarray(0, end).toString();
        pending = pending.subarray(end + 4);
        const key = /sec-websocket-key: (.*)/i.exec(peer.request)[1].trim();
        socket.write(`HTTP/1.1 ${status}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(key)}\r\n\r\n`);
        handshaken = true;
      }
      const { frames, rest } = decodeClientFrames(pending);
      pending = rest;
      peer.frames.push(...frames);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { peer.socket?.destroy(); server.close(); });
  peer.url = `ws://127.0.0.1:${server.address().port}/ws/upload`;
  return peer;
}

function open(url) {
  const ws = new UploadSocket(url);
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve(ws);
    ws.onerror = (event) => reject(event.error);
    ws.onclose = (event) => reject(new Error(`closed ${event.code}`));
  });
}

const waitFor = async (predicate, ms = 2000) => {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await delay(5);
  }
};

test('handshake asks for the upload path and opens on a valid accept key', async (t) => {
  const peer = await startPeer(t);
  const ws = await open(peer.url);
  assert.equal(ws.readyState, UploadSocket.OPEN);
  assert.match(peer.request, /^GET \/ws\/upload HTTP\/1\.1\r\n/);
  assert.match(peer.request, /Sec-WebSocket-Version: 13/);
  ws.close();
});

test('a wrong accept key or a non-101 answer is refused', async (t) => {
  const badKey = await startPeer(t, { accept: () => 'bm9wZQ==' });
  await assert.rejects(open(badKey.url), /refused/);
  const notUpgraded = await startPeer(t, { status: '400 Bad Request' });
  await assert.rejects(open(notUpgraded.url), /refused/);
});

test('frames carry the payload untouched in all three length encodings', async (t) => {
  const peer = await startPeer(t);
  const ws = await open(peer.url);
  const small = '{"op":"seg","seg":3}';
  const medium = crypto.randomBytes(40000);
  const large = crypto.randomBytes(1024 * 1024);
  const view = new Uint8Array(crypto.randomBytes(300));
  ws.send(small);
  ws.send(medium);
  ws.send(large);
  ws.send(view);
  await waitFor(() => peer.frames.length === 4);
  const [a, b, c, d] = peer.frames;
  assert.deepEqual([a.opcode, b.opcode, c.opcode, d.opcode], [1, 2, 2, 2]);
  for (const frame of peer.frames) {
    assert.equal(frame.masked, true, 'client frames keep the mask bit');
    assert.deepEqual([...frame.key], [0, 0, 0, 0], 'zero key leaves the payload as written');
    assert.equal(frame.fin, true);
  }
  assert.equal(a.payload.toString(), small);
  assert.equal(Buffer.compare(b.payload, medium), 0);
  assert.equal(Buffer.compare(c.payload, large), 0);
  assert.equal(Buffer.compare(d.payload, Buffer.from(view)), 0);
  ws.close();
});

test('text messages arrive whole, fragmented or split across TCP chunks', async (t) => {
  const peer = await startPeer(t);
  const ws = await open(peer.url);
  const messages = [];
  ws.onmessage = (event) => messages.push(event.data);
  peer.socket.write(serverFrame(1, '{"op":"ack","seg":1}'));
  peer.socket.write(Buffer.concat([serverFrame(1, '{"op":"se', { fin: false }), serverFrame(0, 'ek","seg":9}')]));
  const long = JSON.stringify({ op: 'error', error: 'x'.repeat(500) });
  const frame = serverFrame(1, long);
  peer.socket.write(frame.subarray(0, 3));
  await delay(20);
  peer.socket.write(frame.subarray(3, 200));
  await delay(20);
  peer.socket.write(frame.subarray(200));
  await waitFor(() => messages.length === 3);
  assert.deepEqual(messages, ['{"op":"ack","seg":1}', '{"op":"seek","seg":9}', long]);
  ws.close();
});

test('a silent client answers a message with an unsolicited pong, a busy one does not', async (t) => {
  const peer = await startPeer(t);
  const ws = await open(peer.url);
  ws.onmessage = () => {};
  peer.socket.write(serverFrame(1, '{"op":"ack","seg":0}'));
  await waitFor(() => peer.frames.length === 1);
  assert.equal(peer.frames[0].opcode, 0xa);
  assert.equal(peer.frames[0].payload.length, 0);

  ws.onmessage = () => ws.send('{"op":"seg","seg":1}');
  peer.socket.write(serverFrame(1, '{"op":"seek","seg":1}'));
  await waitFor(() => peer.frames.length === 2);
  await delay(30);
  assert.equal(peer.frames.length, 2, 'no extra pong when the handler already wrote');
  assert.equal(peer.frames[1].opcode, 1);
  ws.close();
});

test('ping is answered, close is echoed and reported with its code', async (t) => {
  const peer = await startPeer(t);
  const ws = await open(peer.url);
  const closed = new Promise((resolve) => { ws.onclose = resolve; });
  peer.socket.write(serverFrame(9, 'hi'));
  await waitFor(() => peer.frames.length === 1);
  assert.equal(peer.frames[0].opcode, 0xa);
  assert.equal(peer.frames[0].payload.toString(), 'hi');
  peer.socket.write(serverFrame(8, Buffer.from([0x03, 0xe9])));
  const event = await closed;
  assert.equal(event.code, 1001);
  assert.equal(ws.readyState, UploadSocket.CLOSED);
  await waitFor(() => peer.frames.some((frame) => frame.opcode === 8));
  assert.throws(() => ws.send('late'), /not open/);
});

test('a dropped connection reports code 1006', async (t) => {
  const peer = await startPeer(t);
  const ws = await open(peer.url);
  const closed = new Promise((resolve) => { ws.onclose = resolve; });
  peer.socket.destroy();
  assert.equal((await closed).code, 1006);
});

test('oversized or malformed server frames end the connection', async (t) => {
  const peer = await startPeer(t);
  const ws = await open(peer.url);
  const errors = [];
  ws.onerror = (event) => errors.push(event.message);
  const closed = new Promise((resolve) => { ws.onclose = resolve; });
  peer.socket.write(Buffer.from([0x81, 127, 0, 0, 0, 0, 0x7f, 0xff, 0xff, 0xff]));
  await closed;
  assert.deepEqual(errors, ['Upload socket protocol error']);
});

test('connecting to a closed port fails', async () => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  await assert.rejects(open(`ws://127.0.0.1:${port}/ws/upload`));
});
