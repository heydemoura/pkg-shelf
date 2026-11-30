// Password protection, through the real HTTP server: what it locks, sessions,
// changing and removing the password, and the brake on guessing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { Auth } from '../server/auth.js';
import { loadConfig } from '../server/config.js';

const CHEAP_HASH = { N: 1024, r: 8, p: 1, keyLength: 32 }; // the real cost is 16x; tests need speed
// What GET /api/auth (and the password calls) answer.
const OPEN = { enabled: false, authenticated: true, role: 'admin', guestEnabled: false };
const ADMIN = { enabled: true, authenticated: true, role: 'admin', guestEnabled: false };
const LOCKED = { enabled: true, authenticated: false, role: null };

async function start(t, dataDir, extra = {}) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-auth-'));
  const webDir = path.join(dir, 'web');
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>PKG Shelf</title>');
  fs.writeFileSync(path.join(webDir, 'manifest.webmanifest'), '{}');
  const app = await createApp({ host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data'), webDir, initialLibraryPaths: [], version: 'test', ...extra }, { auth: { hash: CHEAP_HASH } });
  await app.listen();
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, route, { body, cookie, headers = {} } = {}) => {
    const response = await fetch(base + route, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    const setCookie = response.headers.get('set-cookie') || '';
    return { status: response.status, body: json, text, setCookie, cookie: setCookie.split(';')[0], headers: response.headers };
  };
  const server = { dir, base, call, app, stopped: false };
  server.stop = async () => {
    if (server.stopped) return;
    server.stopped = true;
    await app.close();
  };
  t.after(async () => {
    await server.stop();
    if (!dataDir) fs.rmSync(dir, { recursive: true, force: true });
  });
  return server;
}

test('without a password everything is open, as before', async (t) => {
  const { call } = await start(t);
  assert.deepEqual((await call('GET', '/api/auth')).body, OPEN);
  assert.equal((await call('GET', '/api/library')).status, 200);
  assert.equal((await call('POST', '/api/auth/login', { body: { password: 'anything' } })).status, 200);
});

test('a password locks the API, while the page and its files stay public', async (t) => {
  const { call } = await start(t);
  assert.match((await call('PUT', '/api/auth/password', { body: { password: 'abc' } })).body.error, /at least 6 characters/);
  const set = await call('PUT', '/api/auth/password', { body: { password: 'open sesame' } });
  assert.deepEqual([set.status, set.body], [200, ADMIN]);
  assert.match(set.setCookie, /^pkgshelf_session=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict$/, 'no Secure over plain http');

  for (const route of ['/api/library', '/api/meta', '/api/settings', '/api/consoles', '/api/events', '/api/icons/abc', '/api/trophies', '/api/packages/abc/download']) {
    const locked = await call('GET', route);
    assert.deepEqual([locked.status, locked.body], [401, { error: 'Password required' }], route);
  }
  assert.equal((await call('POST', '/api/library/scan', { body: {} })).status, 401);
  assert.equal((await call('PUT', '/api/auth/password', { body: { password: 'taking over' } })).status, 401, 'no session, no new password');
  assert.equal((await call('GET', '/')).status, 200, 'the page itself');
  assert.equal((await call('GET', '/manifest.webmanifest')).status, 200);

  assert.equal((await call('GET', '/api/library', { cookie: set.cookie })).status, 200);
  assert.deepEqual((await call('GET', '/api/auth')).body, LOCKED);
  const renewed = await call('GET', '/api/auth', { cookie: set.cookie });
  assert.deepEqual(renewed.body, ADMIN);
  assert.match(renewed.cookie, /^pkgshelf_session=.+/, 'opening the app renews the session');

  const [expires, nonce, signature] = set.cookie.split('=')[1].split('.');
  const forged = [`pkgshelf_session=${Number(expires) + 999}.${nonce}.${signature}`, `pkgshelf_session=${expires}.${nonce}.${signature.slice(0, -2)}xx`, 'pkgshelf_session=nonsense'];
  for (const cookie of forged) assert.equal((await call('GET', '/api/library', { cookie })).status, 401, cookie);
});

test('wrong passwords are refused, then slowed down; the right one gives a session', async (t) => {
  const { call } = await start(t);
  await call('PUT', '/api/auth/password', { body: { password: 'open sesame' } });
  for (let i = 0; i < 6; i++) {
    const wrong = await call('POST', '/api/auth/login', { body: { password: `guess ${i}` } });
    assert.deepEqual([wrong.status, wrong.body.error, wrong.setCookie], [401, 'Wrong password', ''], `guess ${i}`);
  }
  const braked = await call('POST', '/api/auth/login', { body: { password: 'open sesame' } });
  assert.equal(braked.status, 429, 'even the right password waits after six wrong ones');
  assert.match(braked.body.error, /Too many wrong passwords\. Try again in \d+ s\./);
  assert.ok(Number(braked.headers.get('retry-after')) >= 1);
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const right = await call('POST', '/api/auth/login', { body: { password: 'open sesame' } });
  assert.deepEqual([right.status, right.body], [200, ADMIN]);
  assert.equal((await call('GET', '/api/library', { cookie: right.cookie })).status, 200);
  const out = await call('POST', '/api/auth/logout', { cookie: right.cookie });
  assert.match(out.setCookie, /^pkgshelf_session=; Path=\/; Max-Age=0;/);
});

test('behind a trusted proxy, wrong passwords are counted per visitor', async (t) => {
  // The test connects from 127.0.0.1, standing in for the proxy.
  const behind = await start(t, undefined, { trustProxy: ['127.0.0.1'] });
  await behind.call('PUT', '/api/auth/password', { body: { password: 'open sesame' } });
  const from = (address) => ({ headers: { 'X-Forwarded-For': address } });
  for (let i = 0; i < 6; i++) await behind.call('POST', '/api/auth/login', { body: { password: `guess ${i}` }, ...from('203.0.113.7') });
  assert.equal((await behind.call('POST', '/api/auth/login', { body: { password: 'open sesame' }, ...from('203.0.113.7') })).status, 429, 'the guesser waits');
  assert.equal((await behind.call('POST', '/api/auth/login', { body: { password: 'open sesame' }, ...from('198.51.100.9') })).status, 200, 'another visitor does not');
  // Only the entry the proxy added counts: a made-up one in front changes nothing.
  assert.equal((await behind.call('POST', '/api/auth/login', { body: { password: 'open sesame' }, ...from('198.51.100.9, 203.0.113.7') })).status, 429);

  // Without --trust-proxy the header means nothing: everyone here is 127.0.0.1.
  const direct = await start(t);
  await direct.call('PUT', '/api/auth/password', { body: { password: 'open sesame' } });
  for (let i = 0; i < 6; i++) await direct.call('POST', '/api/auth/login', { body: { password: `guess ${i}` }, ...from('203.0.113.7') });
  assert.equal((await direct.call('POST', '/api/auth/login', { body: { password: 'open sesame' }, ...from('198.51.100.9') })).status, 429, 'a made-up address does not dodge the brake');
});

test('changing the password needs the current one and signs every other browser out', async (t) => {
  const { call, base } = await start(t);
  const mine = (await call('PUT', '/api/auth/password', { body: { password: 'open sesame' } })).cookie;
  const theirs = (await call('POST', '/api/auth/login', { body: { password: 'open sesame' } })).cookie;

  // Their live updates are open before the change...
  const stream = await fetch(`${base}/api/events`, { headers: { Cookie: theirs } });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  await reader.read();

  assert.deepEqual((await call('PUT', '/api/auth/password', { cookie: mine, body: { current: 'wrong', password: 'new secret' } })).body, { error: 'The current password is wrong' });
  const changed = await call('PUT', '/api/auth/password', { cookie: mine, body: { current: 'open sesame', password: 'new secret' } });
  assert.equal(changed.status, 200);

  // ...and end with it.
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  assert.equal((await call('GET', '/api/library', { cookie: theirs })).status, 401, 'their session ended');
  assert.equal((await call('GET', '/api/library', { cookie: mine })).status, 401, 'the old cookie is no longer valid');
  assert.equal((await call('GET', '/api/library', { cookie: changed.cookie })).status, 200, 'the one who changed it got a new one');
  assert.equal((await call('POST', '/api/auth/login', { body: { password: 'open sesame' } })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { body: { password: 'new secret' } })).status, 200);
});

test('removing the password needs the current one and opens PKG Shelf again', async (t) => {
  const { call } = await start(t);
  const session = (await call('PUT', '/api/auth/password', { body: { password: 'open sesame' } })).cookie;
  assert.equal((await call('POST', '/api/auth/password/remove', { body: { current: 'open sesame' } })).status, 401, 'needs a session');
  assert.equal((await call('POST', '/api/auth/password/remove', { cookie: session, body: { current: 'nope' } })).status, 403);
  const removed = await call('POST', '/api/auth/password/remove', { cookie: session, body: { current: 'open sesame' } });
  assert.deepEqual(removed.body, OPEN);
  assert.match(removed.setCookie, /Max-Age=0/);
  assert.equal((await call('GET', '/api/library')).status, 200);
});

test('the password and sessions survive a restart; the cookie is Secure behind an https proxy', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = await start(t, dir);
  const set = await first.call('PUT', '/api/auth/password', { body: { password: 'open sesame' }, headers: { 'X-Forwarded-Proto': 'https' } });
  assert.match(set.setCookie, /; Secure$/);
  const file = path.join(dir, 'data', 'auth.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'only the server user can read the hash');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /open sesame/);
  await first.stop();

  const second = await start(t, dir);
  assert.deepEqual((await second.call('GET', '/api/auth', { cookie: set.cookie })).body, ADMIN);
  assert.equal((await second.call('GET', '/api/library')).status, 401);
});

test('--clear-password removes a forgotten password', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = await start(t, dir);
  const session = (await server.call('PUT', '/api/auth/password', { body: { password: 'open sesame' } })).cookie;
  await server.stop();

  const config = loadConfig(['--clear-password', '--data', path.join(dir, 'data')], {});
  assert.equal(config.clearPassword, true);
  assert.equal(new Auth({ dataDir: config.dataDir }).clearPassword(), true);
  assert.equal(new Auth({ dataDir: config.dataDir }).clearPassword(), false, 'nothing left to clear');

  const again = await start(t, dir);
  assert.deepEqual((await again.call('GET', '/api/auth')).body, OPEN);
  assert.equal((await again.call('PUT', '/api/auth/password', { body: { password: 'brand new' } })).status, 200);
  assert.equal((await again.call('GET', '/api/library', { cookie: session })).status, 401, 'old sessions stay dead');
});
