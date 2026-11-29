// The uninstall payload: writing the title into it, reading its report, and
// talking to the console's ELF loader.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { parseReport, payloadFor, reportProblem, runPayload } from '../server/uninstall/index.js';

const ORIGINAL = fs.readFileSync(new URL('../server/uninstall/uninstall.elf', import.meta.url));
const MARKER = Buffer.from('PKGSHELF-UNINSTALL-TITLE:');

test('the title is written after the marker and nowhere else', () => {
  const elf = payloadFor('PPSA01474');
  assert.equal(elf.readUInt32BE(0), 0x7f454c46, 'still an ELF');
  assert.equal(elf.length, ORIGINAL.length);
  const at = ORIGINAL.indexOf(MARKER) + MARKER.length;
  assert.equal(elf.toString('latin1', at, at + 10), 'PPSA01474\0');
  const changed = [];
  for (let i = 0; i < elf.length; i++) if (elf[i] !== ORIGINAL[i]) changed.push(i);
  assert.ok(changed.every((i) => i >= at && i < at + 10), 'only the title bytes differ');
  assert.deepEqual(ORIGINAL.subarray(at, at + 16), Buffer.alloc(16), 'the shipped payload has no title');
  for (const bad of ['', 'ppsa01474', 'PPSA0147', 'PPSA014745', 'PPSA0147X', 'PPSA01474;rm']) assert.throws(() => payloadFor(bad), /Not a title ID/);
});

test('the report is read from the payload lines, ignoring the console log mixed in', () => {
  const output = [
    '[SceLncUtil] W:\\Build\\lnc_util_ipc_client.cpp(382) getAppStatus: LNC_ISOK::0x80940004',
    'PKGSHELF uninstall 1', 'PKGSHELF title=PPSA00000', 'PKGSHELF user=0x00000000', 'PKGSHELF init=0x00000000',
    'PKGSHELF app=0x00000000', 'PKGSHELF patch=0x00000000', 'PKGSHELF addcont=0x80A30003', 'PKGSHELF done', '',
  ].join('\n'); // what the real console answered for a title that isn't installed
  const report = parseReport(output);
  assert.deepEqual(report, { version: 1, title: 'PPSA00000', error: '', done: true, user: 0, init: 0, app: 0, patch: 0, addcont: 0x80a30003 });
  assert.equal(reportProblem(report, output), '');

  assert.match(reportProblem(parseReport(''), ''), /ELF loader did not run the uninstaller$/);
  assert.match(reportProblem(parseReport('[elfldr.elf] Error spawning payload\n'), '[elfldr.elf] Error spawning payload\n'), /did not run the uninstaller: \[elfldr\.elf\] Error spawning payload/);
  assert.match(reportProblem(parseReport('PKGSHELF uninstall 2\n'), ''), /Unexpected uninstaller version 2/);
  assert.match(reportProblem(parseReport('PKGSHELF uninstall 1\nPKGSHELF error=no-title\n'), ''), /stopped: no-title/);
  assert.match(reportProblem(parseReport('PKGSHELF uninstall 1\nPKGSHELF init=0x80020001\n'), ''), /install service did not start \(0x80020001\)/);
  assert.match(reportProblem(parseReport('PKGSHELF uninstall 1\nPKGSHELF init=0x00000000\n'), 'x'), /stopped before removing anything/);
  assert.match(reportProblem(parseReport('PKGSHELF uninstall 1\nPKGSHELF init=0x0\nPKGSHELF app=0x80a30005\n'), ''), /refused to uninstall the game \(0x80A30005\)/);
});

async function loader(onConnection) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: server.address().port,
    close: () => new Promise((done) => {
      server.close(done);
      for (const socket of sockets) socket.destroy(); // a socket nobody reads never sees the other side close
    }),
  };
}

test('the payload is sent whole, our side is closed, and its output is read until it exits', async (t) => {
  let received = null;
  const fake = await loader((socket) => {
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => { // only after the sender closes its side, as PKG Manager does too
      received = Buffer.concat(chunks);
      socket.end('PKGSHELF uninstall 1\nPKGSHELF done\n');
    });
  });
  t.after(() => fake.close());
  const elf = payloadFor('CUSA00001');
  assert.equal(await runPayload('127.0.0.1', fake.port, elf), 'PKGSHELF uninstall 1\nPKGSHELF done\n');
  assert.deepEqual(received, elf);
});

test('a missing or stuck loader is reported', async (t) => {
  const closed = await loader(() => {});
  const port = closed.port;
  await closed.close();
  await assert.rejects(runPayload('127.0.0.1', port, payloadFor('PPSA00001')), new RegExp(`Nothing answers on port ${port}, the console's ELF loader`));

  const stuck = await loader(() => {}); // takes the payload and never answers
  t.after(() => stuck.close());
  await assert.rejects(runPayload('127.0.0.1', stuck.port, payloadFor('PPSA00001'), { timeout: 300 }), /did not finish within 0 s/);
});
