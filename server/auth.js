// Optional passwords. Without one, PKG Shelf is open to whoever reaches it, as
// before. With one, every /api call needs a session cookie, which the login
// page gets in exchange for a password. The web app's own files (page,
// scripts, icons, manifest) stay public: they hold no data, and the login
// page is made of them.
//
// Two passwords, told apart on the same login screen:
// - the admin password: everything;
// - the guest password (optional, set by the admin): browsing the library
//   and downloading packages only. What a guest may call is listed in
//   app.js (GUEST_ROUTES); everything else answers 403.
//
// - Passwords are kept as scrypt hashes with their own salt, in auth.json.
// - Sessions are signed tokens (HMAC-SHA256) that carry the role. Each role
//   has its own signing key: changing the admin password signs other admins
//   out, changing the guest password signs guests out.
// - Wrong passwords from one address are free five times, then each one
//   costs a growing wait (2 s, 4 s, ... up to 5 minutes).
// - A forgotten password: run PKG Shelf once with --clear-password.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { JsonStore } from './store.js';
import { HttpError, clientAddress } from './http.js';

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'pkgshelf_session';
const SESSION_SECONDS = 180 * 24 * 3600; // renewed every time the app opens
const HASH = { N: 16384, r: 8, p: 1, keyLength: 64 };
const MIN_LENGTH = 6;
const MAX_LENGTH = 256;
const FREE_ATTEMPTS = 5;
const MAX_WAIT_MS = 5 * 60_000;
const FORGET_AFTER_MS = 15 * 60_000;
// Role -> where its password hash and its signing key are kept.
const ROLES = { admin: { hash: 'password', key: 'secret' }, guest: { hash: 'guest', key: 'guestSecret' } };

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

function checkLength(password) {
  if (typeof password !== 'string' || password.length < MIN_LENGTH) throw new HttpError(400, `Use at least ${MIN_LENGTH} characters`);
  if (password.length > MAX_LENGTH) throw new HttpError(400, `Use at most ${MAX_LENGTH} characters`);
}

export class Auth {
  #store;
  #file;
  #failures = new Map(); // remote address -> { count, until, last }
  #hash;
  #trustProxy;
  onChange = () => {};

  // trustProxy: addresses of reverse proxies in front of PKG Shelf, so wrong
  // passwords are counted per visitor instead of all as the proxy's.
  constructor({ dataDir, hash = HASH, trustProxy = [] }) {
    this.#hash = hash;
    this.#trustProxy = trustProxy;
    this.#file = path.join(dataDir, 'auth.json');
    this.#store = new JsonStore(this.#file, { password: null, guest: null, secret: '', guestSecret: '' });
    const data = this.#store.data;
    if (!data.secret || !data.guestSecret) {
      data.secret ||= newSecret();
      data.guestSecret ||= newSecret();
      this.#save();
    }
  }

  get enabled() {
    return Boolean(this.#store.data.password);
  }

  get guestEnabled() {
    return this.enabled && Boolean(this.#store.data.guest);
  }

  // 'admin', 'guest', or null (no session). Without a password, everyone is admin.
  role(req) {
    return this.enabled ? this.#role(cookieValue(req.headers.cookie, COOKIE)) : 'admin';
  }

  // The app asks this when it opens; a valid session is renewed on the way.
  status(req, res) {
    const role = this.role(req);
    if (this.enabled && role) this.#issue(req, res, role);
    return this.#view(role);
  }

  // The password decides the role.
  async login(req, res, password) {
    if (!this.enabled) return this.#view('admin');
    const role = await this.#confirm(req, password, ['admin', 'guest'], 401, 'Wrong password');
    this.#issue(req, res, role);
    return this.#view(role);
  }

  logout(req, res) {
    res.setHeader('Set-Cookie', this.#cookie(req, '', 0));
    return this.#view(this.enabled ? null : 'admin');
  }

  // Sets the admin password, or changes it (which needs the current one).
  async setPassword(req, res, { current, password }) {
    checkLength(password);
    if (this.enabled) await this.#confirm(req, current, ['admin'], 403, 'The current password is wrong');
    if (this.guestEnabled && await this.#matches('guest', password)) throw new HttpError(400, 'Use a different password from the guest password');
    this.#store.data.password = await this.#hashOf(password);
    this.#store.data.secret = newSecret();
    this.#save();
    this.#issue(req, res, 'admin'); // other admins are signed out, not the one who changed it
    this.onChange();
    return this.#view('admin');
  }

  // Removing the admin password opens PKG Shelf to everyone, so the guest
  // password goes too.
  async removePassword(req, res, { current }) {
    if (!this.enabled) return this.#view('admin');
    await this.#confirm(req, current, ['admin'], 403, 'The current password is wrong');
    Object.assign(this.#store.data, { password: null, guest: null, secret: newSecret(), guestSecret: newSecret() });
    this.#save();
    res.setHeader('Set-Cookie', this.#cookie(req, '', 0));
    this.onChange();
    return this.#view('admin');
  }

  // The guest password: set or changed by an admin, with the admin's own password.
  async setGuestPassword(req, res, { current, password }) {
    if (!this.enabled) throw new HttpError(409, 'Set your own password first');
    checkLength(password);
    await this.#confirm(req, current, ['admin'], 403, 'Your password is wrong');
    if (await this.#matches('admin', password)) throw new HttpError(400, 'Use a different password from yours');
    this.#store.data.guest = await this.#hashOf(password);
    this.#store.data.guestSecret = newSecret(); // signs guests out
    this.#save();
    this.onChange();
    return this.#view('admin');
  }

  async removeGuestPassword(req, res, { current }) {
    if (!this.guestEnabled) return this.#view('admin');
    await this.#confirm(req, current, ['admin'], 403, 'Your password is wrong');
    this.#store.data.guest = null;
    this.#store.data.guestSecret = newSecret();
    this.#save();
    this.onChange();
    return this.#view('admin');
  }

  // For `pkg-shelf --clear-password`, when the password is forgotten.
  clearPassword() {
    const had = this.enabled;
    Object.assign(this.#store.data, { password: null, guest: null, secret: newSecret(), guestSecret: newSecret() });
    this.#save();
    return had;
  }

  #view(role) {
    const view = { enabled: this.enabled, authenticated: Boolean(role), role: role || null };
    if (role === 'admin') view.guestEnabled = this.guestEnabled;
    return view;
  }

  // Written at once: a password must not be lost to a crash or restart.
  // Readable by the server's user only: it holds the hashes and signing keys.
  #save() {
    this.#store.touch();
    this.#store.flushSync();
    try { fs.chmodSync(this.#file, 0o600); } catch {}
  }

  async #hashOf(password) {
    const salt = crypto.randomBytes(16).toString('base64url');
    const { keyLength, ...cost } = this.#hash;
    const hash = (await scrypt(password, salt, keyLength, cost)).toString('base64url');
    return { scheme: 'scrypt', salt, hash, ...this.#hash };
  }

  // Which of `roles` the password belongs to; a wrong one counts towards the brake.
  async #confirm(req, password, roles, status, message) {
    const address = clientAddress(req, this.#trustProxy);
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
    if (typeof password === 'string' && password.length <= MAX_LENGTH) {
      for (const role of roles) {
        if (await this.#matches(role, password)) {
          this.#failures.delete(address);
          return role;
        }
      }
    }
    const count = (record?.count || 0) + 1;
    const wait = count > FREE_ATTEMPTS ? Math.min(MAX_WAIT_MS, 1000 * 2 ** (count - FREE_ATTEMPTS)) : 0;
    this.#failures.set(address, { count, until: now + wait, last: now });
    throw new HttpError(status, message);
  }

  async #matches(role, password) {
    const stored = this.#store.data[ROLES[role].hash];
    if (!stored || (role === 'guest' && !this.enabled)) return false;
    const expected = Buffer.from(stored.hash, 'base64url');
    const actual = await scrypt(password, stored.salt, expected.length, { N: stored.N, r: stored.r, p: stored.p });
    return crypto.timingSafeEqual(actual, expected);
  }

  #sign(role, payload) {
    return crypto.createHmac('sha256', this.#store.data[ROLES[role].key]).update(payload).digest('base64url');
  }

  // Tokens: "expires.nonce.role.signature". Sessions from before guest access
  // ("expires.nonce.signature") are admin sessions.
  #role(token) {
    const parts = token.split('.');
    let role;
    let payload;
    if (parts.length === 3) {
      role = 'admin';
      payload = `${parts[0]}.${parts[1]}`;
    } else if (parts.length === 4 && Object.hasOwn(ROLES, parts[2])) {
      role = parts[2];
      payload = parts.slice(0, 3).join('.');
    } else {
      return null;
    }
    if (!/^\d+$/.test(parts[0]) || Number(parts[0]) * 1000 <= Date.now()) return null;
    if (role === 'guest' && !this.guestEnabled) return null;
    const expected = Buffer.from(this.#sign(role, payload));
    const actual = Buffer.from(parts[parts.length - 1]);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected) ? role : null;
  }

  #issue(req, res, role) {
    const payload = `${Math.floor(Date.now() / 1000) + SESSION_SECONDS}.${crypto.randomBytes(12).toString('base64url')}.${role}`;
    res.setHeader('Set-Cookie', this.#cookie(req, `${payload}.${this.#sign(role, payload)}`, SESSION_SECONDS));
  }

  #cookie(req, value, maxAge) {
    return `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${isHttps(req) ? '; Secure' : ''}`;
  }
}
