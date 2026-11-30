// Guest access, through the real HTTP server: a second password that only
// opens the library and its package files.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { buildPkg } from '../tools/make-fixtures.mjs';

const CHEAP_HASH = { N: 1024, r: 8, p: 1, keyLength: 32 };
const ADMIN_PASSWORD = 'admin secret';
const GUEST_PASSWORD = 'guest secret';

async function start(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-guest-'));
  const library = path.join(dir, 'library');
  const built = await buildPkg({ path: path.join(library, 'game.pkg'), titleId: 'PPSA90009', title: 'Guest Run', kind: 'base', version: '01.000.000', size: 3 * 1024 * 1024 + 17, fill: 'random', seed: 'guest' });
  const app = await createApp({ host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data'), webDir: path.join(dir, 'web'), initialLibraryPaths: [library], version: 'test' }, { auth: { hash: CHEAP_HASH } });
  await app.listen();
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, route, { body, cookie } = {}) => {
    const response = await fetch(base + route, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    let json = null;
    try { json = JSON.parse(buffer.toString('utf8')); } catch {}
    return { status: response.status, body: json, buffer, cookie: (response.headers.get('set-cookie') || '').split(';')[0] };
  };
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // The package is on the shelf before anything else.
  for (let i = 0; i < 200; i++) {
    const data = (await call('GET', '/api/library')).body;
    if (!data.scan.scanning && data.packages.length === 1) return { dir, base, call, built, pkg: data.packages[0] };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('library scan did not finish');
}

// Live events seen on a stream for `ms` milliseconds, by name.
async function events(base, cookie, ms, during = async () => {}) {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/events`, { headers: { Cookie: cookie }, signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const names = [];
  let text = '';
  const reading = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString('utf8');
      }
    } catch {}
  })();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await during();
  await new Promise((resolve) => setTimeout(resolve, ms));
  controller.abort();
  await reading;
  for (const match of text.matchAll(/^event: (\S+)$/gm)) names.push(match[1]);
  return names;
}

test('the guest password: set by an admin, with the admin password, and never the same', async (t) => {
  const { call } = await start(t);
  assert.deepEqual((await call('PUT', '/api/auth/guest-password', { body: { current: '', password: GUEST_PASSWORD } })).body, { error: 'Set your own password first' });
  const admin = (await call('PUT', '/api/auth/password', { body: { password: ADMIN_PASSWORD } })).cookie;
  assert.equal((await call('PUT', '/api/auth/guest-password', { body: { current: ADMIN_PASSWORD, password: GUEST_PASSWORD } })).status, 401, 'needs a session');
  assert.deepEqual((await call('PUT', '/api/auth/guest-password', { cookie: admin, body: { current: 'nope', password: GUEST_PASSWORD } })).body, { error: 'Your password is wrong' });
  assert.deepEqual((await call('PUT', '/api/auth/guest-password', { cookie: admin, body: { current: ADMIN_PASSWORD, password: ADMIN_PASSWORD } })).body, { error: 'Use a different password from yours' });
  assert.deepEqual((await call('PUT', '/api/auth/guest-password', { cookie: admin, body: { current: ADMIN_PASSWORD, password: 'short' } })).body, { error: 'Use at least 6 characters' });
  const set = await call('PUT', '/api/auth/guest-password', { cookie: admin, body: { current: ADMIN_PASSWORD, password: GUEST_PASSWORD } });
  assert.deepEqual(set.body, { enabled: true, authenticated: true, role: 'admin', guestEnabled: true });
  assert.deepEqual((await call('GET', '/api/auth', { cookie: admin })).body.guestEnabled, true);
  assert.deepEqual((await call('PUT', '/api/auth/password', { cookie: admin, body: { current: ADMIN_PASSWORD, password: GUEST_PASSWORD } })).body, { error: 'Use a different password from the guest password' });
});

test('the guest password signs in as a guest, who gets the library and its files, nothing else', async (t) => {
  const { call, base, built, pkg } = await start(t);
  const admin = (await call('PUT', '/api/auth/password', { body: { password: ADMIN_PASSWORD } })).cookie;
  await call('PUT', '/api/auth/guest-password', { cookie: admin, body: { current: ADMIN_PASSWORD, password: GUEST_PASSWORD } });
  const login = await call('POST', '/api/auth/login', { body: { password: GUEST_PASSWORD } });
  assert.deepEqual(login.body, { enabled: true, authenticated: true, role: 'guest' });
  const guest = login.cookie;
  assert.deepEqual((await call('GET', '/api/auth', { cookie: guest })).body, { enabled: true, authenticated: true, role: 'guest' });
  assert.equal((await call('POST', '/api/auth/login', { body: { password: ADMIN_PASSWORD } })).body.role, 'admin');

  // Allowed.
  assert.equal((await call('GET', '/api/meta', { cookie: guest })).status, 200);
  assert.equal((await call('GET', '/api/library', { cookie: guest })).body.packages[0].id, pkg.id);
  if (pkg.icon) assert.equal((await call('GET', `/api/icons/${pkg.icon}.png`, { cookie: guest })).status, 200);
  const download = await call('GET', `/api/packages/${pkg.id}/download`, { cookie: guest });
  assert.equal(download.status, 200);
  assert.equal(crypto.createHash('sha256').update(download.buffer).digest('hex'), built.sha256);
  assert.equal((await call('HEAD', `/api/packages/${pkg.id}/download`, { cookie: guest })).status, 200);

  // Refused: consoles, installs, uninstalling, trophies, settings, the file system, scans, passwords.
  const refused = [
    ['GET', '/api/consoles'], ['POST', '/api/consoles', { name: 'x', host: '10.0.0.9' }], ['POST', '/api/consoles/probe', { host: '10.0.0.9' }],
    ['GET', '/api/consoles/c1/eligibility'], ['POST', '/api/consoles/c1/refresh', {}], ['POST', '/api/consoles/c1/trophies/sync', {}],
    ['POST', '/api/consoles/c1/uninstall', { titleId: 'PPSA90009' }], ['GET', '/api/uninstalls'],
    ['GET', '/api/installs'], ['POST', '/api/installs', { consoleId: 'c1', packageIds: [pkg.id] }],
    ['GET', '/api/trophies'], ['GET', '/api/trophy-icons/abc'],
    ['GET', '/api/settings'], ['PUT', '/api/settings', { scanIntervalMinutes: 5 }], ['GET', '/api/fs'],
    ['POST', '/api/library/scan', {}],
    ['PUT', '/api/auth/password', { current: GUEST_PASSWORD, password: 'taking over' }],
    ['PUT', '/api/auth/guest-password', { current: GUEST_PASSWORD, password: 'another one' }],
    ['POST', '/api/auth/guest-password/remove', { current: GUEST_PASSWORD }],
  ];
  for (const [method, route, body] of refused) {
    const answer = await call(method, route, { cookie: guest, body });
    assert.deepEqual([answer.status, answer.body], [403, { error: 'Guests can only browse and download packages' }], `${method} ${route}`);
  }

  // Live updates: the library, never the consoles, installs, trophies or uninstalls.
  const seen = await events(base, guest, 400, async () => {
    await call('POST', '/api/consoles', { cookie: admin, body: { name: 'Shelf PS5', host: '10.0.0.9' } });
    await call('POST', '/api/library/scan', { cookie: admin, body: {} });
  });
  assert.ok(seen.includes('library'), `guest saw ${seen}`);
  assert.deepEqual(seen.filter((name) => name !== 'library'), [], 'nothing but library events');
  const adminSeen = await events(base, admin, 100);
  assert.ok(adminSeen.includes('consoles') && adminSeen.includes('installs'), 'admins still get everything');
});

test('each password signs out its own sessions; removing yours removes the guest password too', async (t) => {
  const { call, dir } = await start(t);
  let admin = (await call('PUT', '/api/auth/password', { body: { password: ADMIN_PASSWORD } })).cookie;
  await call('PUT', '/api/auth/guest-password', { cookie: admin, body: { current: ADMIN_PASSWORD, password: GUEST_PASSWORD } });
  const guest = (await call('POST', '/api/auth/login', { body: { password: GUEST_PASSWORD } })).cookie;
  const otherAdmin = (await call('POST', '/api/auth/login', { body: { password: ADMIN_PASSWORD } })).cookie;

  // A new admin password: other admins out, guests stay.
  admin = (await call('PUT', '/api/auth/password', { cookie: admin, body: { current: ADMIN_PASSWORD, password: 'new admin secret' } })).cookie;
  assert.equal((await call('GET', '/api/library', { cookie: otherAdmin })).status, 401);
  assert.equal((await call('GET', '/api/library', { cookie: guest })).status, 200);

  // A new guest password: guests out, admins stay.
  await call('PUT', '/api/auth/guest-password', { cookie: admin, body: { current: 'new admin secret', password: 'new guest secret' } });
  assert.equal((await call('GET', '/api/library', { cookie: guest })).status, 401);
  assert.equal((await call('GET', '/api/library', { cookie: admin })).status, 200);
  assert.equal((await call('POST', '/api/auth/login', { body: { password: GUEST_PASSWORD } })).status, 401);
  const newGuest = (await call('POST', '/api/auth/login', { body: { password: 'new guest secret' } })).cookie;

  // Sessions from before guest access ("expires.nonce.signature") are admin sessions.
  const { secret } = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'auth.json'), 'utf8'));
  const payload = `${Math.floor(Date.now() / 1000) + 3600}.oldnonce`;
  const old = `pkgshelf_session=${payload}.${crypto.createHmac('sha256', secret).update(payload).digest('base64url')}`;
  assert.equal((await call('GET', '/api/auth', { cookie: old })).body.role, 'admin');
  const forged = `pkgshelf_session=${payload}.guest.${crypto.createHmac('sha256', secret).update(`${payload}.guest`).digest('base64url')}`;
  assert.equal((await call('GET', '/api/library', { cookie: forged })).status, 401, 'the admin key does not sign guest sessions');

  // Removing the guest password ends guest sessions.
  await call('POST', '/api/auth/guest-password/remove', { cookie: admin, body: { current: 'new admin secret' } });
  assert.equal((await call('GET', '/api/library', { cookie: newGuest })).status, 401);
  assert.equal((await call('GET', '/api/auth', { cookie: admin })).body.guestEnabled, false);

  // Removing the admin password opens PKG Shelf, and the guest password goes with it.
  await call('PUT', '/api/auth/guest-password', { cookie: admin, body: { current: 'new admin secret', password: 'new guest secret' } });
  await call('POST', '/api/auth/password/remove', { cookie: admin, body: { current: 'new admin secret' } });
  assert.deepEqual((await call('GET', '/api/auth')).body, { enabled: false, authenticated: true, role: 'admin', guestEnabled: false });
  await call('PUT', '/api/auth/password', { body: { password: ADMIN_PASSWORD } });
  assert.equal((await call('POST', '/api/auth/login', { body: { password: 'new guest secret' } })).status, 401, 'no guest password left');
});
