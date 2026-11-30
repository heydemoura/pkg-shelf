// Optional password. Without one, PKG Shelf is open to whoever reaches it, as
// before. With one, every /api call needs a session cookie, which the login
// page gets in exchange for the password. The web app's own files (page,
// scripts, icons, manifest) stay public: they hold no data, and the login
// page is made of them.
//
// - The password is kept as an scrypt hash with its own salt, in auth.json.
// - Sessions are signed tokens (HMAC-SHA256). Setting, changing or removing
//   the password replaces the signing key, which signs every other session out.
// - Wrong passwords from one address are free five times, then each one
//   costs a growing wait (2 s, 4 s, ... up to 5 minutes).
// - A forgotten password: run PKG Shelf once with --clear-password.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { JsonStore } from './store.js';
import { HttpError } from './http.js';

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'pkgshelf_session';
const SESSION_SECONDS = 180 * 24 * 3600; // renewed every time the app opens
const HASH = { N: 16384, r: 8, p: 1, keyLength: 64 };
const MIN_LENGTH = 6;
const MAX_LENGTH = 256;
const FREE_ATTEMPTS = 5;
const MAX_WAIT_MS = 5 * 60_000;
const FORGET_AFTER_MS = 15 * 60_000;

const newSecret = () => crypto.randomBytes(32).toString('base64url');

function cookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}

// Secure when the browser reached us over https, directly or through a proxy.
function isHttps(req) {
  return Boolean(req.socket?.encrypted) || /(^|,)\s*https\s*(,|$)/i.test(String(req.headers['x-forwarded-proto'] || ''));
}

export class Auth {
  #store;
  #file;
  #failures = new Map(); // remote address -> { count, until, last }
  #hash;
  onChange = () => {};

  constructor({ dataDir, hash = HASH }) {
    this.#hash = hash;
    this.#file = path.join(dataDir, 'auth.json');
    this.#store = new JsonStore(this.#file, { password: null, secret: '' });
    if (!this.#store.data.secret) {
      this.#store.data.secret = newSecret();
      this.#save();
    }
  }

  get enabled() {
    return Boolean(this.#store.data.password);
  }

  // True when the request may use the API: no password, or a valid session.
  check(req) {
    return !this.enabled || this.#valid(cookieValue(req.headers.cookie, COOKIE));
  }

  // The app asks this when it opens; a valid session is renewed on the way.
  status(req, res) {
    const authenticated = this.check(req);
    if (this.enabled && authenticated) this.#issue(req, res);
    return { enabled: this.enabled, authenticated };
  }

  async login(req, res, password) {
    if (!this.enabled) return { enabled: false, authenticated: true };
    await this.#confirm(req, password, 401, 'Wrong password');
    this.#issue(req, res);
    return { enabled: true, authenticated: true };
  }

  logout(req, res) {
    res.setHeader('Set-Cookie', this.#cookie(req, '', 0));
    return { enabled: this.enabled, authenticated: !this.enabled };
  }

  // Sets the password, or changes it (which needs the current one).
  async setPassword(req, res, { current, password }) {
    if (typeof password !== 'string' || password.length < MIN_LENGTH) throw new HttpError(400, `Use at least ${MIN_LENGTH} characters`);
    if (password.length > MAX_LENGTH) throw new HttpError(400, `Use at most ${MAX_LENGTH} characters`);
    if (this.enabled) await this.#confirm(req, current, 403, 'The current password is wrong');
    const salt = crypto.randomBytes(16).toString('base64url');
    const { keyLength, ...cost } = this.#hash;
    const hash = (await scrypt(password, salt, keyLength, cost)).toString('base64url');
    this.#store.data.password = { scheme: 'scrypt', salt, hash, ...this.#hash };
    this.#store.data.secret = newSecret();
    this.#save();
    this.#issue(req, res); // everybody else is signed out, not the one who changed it
    this.onChange();
    return { enabled: true, authenticated: true };
  }

  async removePassword(req, res, { current }) {
    if (!this.enabled) return { enabled: false, authenticated: true };
    await this.#confirm(req, current, 403, 'The current password is wrong');
    this.#store.data.password = null;
    this.#store.data.secret = newSecret();
    this.#save();
    res.setHeader('Set-Cookie', this.#cookie(req, '', 0));
    this.onChange();
    return { enabled: false, authenticated: true };
  }

  // For `pkg-shelf --clear-password`, when the password is forgotten.
  clearPassword() {
    const had = this.enabled;
    this.#store.data.password = null;
    this.#store.data.secret = newSecret();
    this.#save();
    return had;
  }

  // Written at once: a password must not be lost to a crash or restart.
  // Readable by the server's user only: it holds the hash and the signing key.
  #save() {
    this.#store.touch();
    this.#store.flushSync();
    try { fs.chmodSync(this.#file, 0o600); } catch {}
  }

  async #confirm(req, password, status, message) {
    const address = req.socket?.remoteAddress || '';
    const now = Date.now();
    let record = this.#failures.get(address);
    if (record && now - record.last > FORGET_AFTER_MS) {
      this.#failures.delete(address);
      record = null;
    }
    if (record && now < record.until) {
      const seconds = Math.ceil((record.until - now) / 1000);
      throw new HttpError(429, `Too many wrong passwords. Try again in ${seconds} s.`, { retryAfter: seconds });
    }
    if (typeof password === 'string' && password.length <= MAX_LENGTH && await this.#matches(password)) {
      this.#failures.delete(address);
      return;
    }
    const count = (record?.count || 0) + 1;
    const wait = count > FREE_ATTEMPTS ? Math.min(MAX_WAIT_MS, 1000 * 2 ** (count - FREE_ATTEMPTS)) : 0;
    this.#failures.set(address, { count, until: now + wait, last: now });
    throw new HttpError(status, message);
  }

  async #matches(password) {
    const stored = this.#store.data.password;
    if (!stored) return false;
    const expected = Buffer.from(stored.hash, 'base64url');
    const actual = await scrypt(password, stored.salt, expected.length, { N: stored.N, r: stored.r, p: stored.p });
    return crypto.timingSafeEqual(actual, expected);
  }

  #sign(payload) {
    return crypto.createHmac('sha256', this.#store.data.secret).update(payload).digest('base64url');
  }

  #valid(token) {
    const parts = token.split('.');
    if (parts.length !== 3 || !/^\d+$/.test(parts[0])) return false;
    const expected = Buffer.from(this.#sign(`${parts[0]}.${parts[1]}`));
    const actual = Buffer.from(parts[2]);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected) && Number(parts[0]) * 1000 > Date.now();
  }

  #issue(req, res) {
    const payload = `${Math.floor(Date.now() / 1000) + SESSION_SECONDS}.${crypto.randomBytes(12).toString('base64url')}`;
    res.setHeader('Set-Cookie', this.#cookie(req, `${payload}.${this.#sign(payload)}`, SESSION_SECONDS));
  }

  #cookie(req, value, maxAge) {
    return `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${isHttps(req) ? '; Secure' : ''}`;
  }
}
