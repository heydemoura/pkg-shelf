// Minimal HTTP toolkit on node:http: a path router, JSON helpers, static files
// with SPA fallback, and a server-sent-events hub. No framework needed for a
// dozen routes.
import fs from 'node:fs';
import path from 'node:path';

export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const MAX_BODY = 1024 * 1024;

// The address a request came from. Behind a reverse proxy listed in
// --trust-proxy, every connection comes from the proxy, so the visitor is the
// last X-Forwarded-For entry: the one the proxy itself added. Entries before
// it could be made up by the visitor, and the header means nothing when the
// connection doesn't come from a trusted proxy.
export function clientAddress(req, trustedProxies = []) {
  const peer = plainAddress(req.socket?.remoteAddress || '');
  if (!trustedProxies.includes(peer)) return peer;
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((entry) => entry.trim()).filter(Boolean);
  return plainAddress(forwarded[forwarded.length - 1] || peer);
}

const plainAddress = (address) => address.replace(/^::ffff:/i, '');

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request body is too large');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export class Router {
  #routes = [];

  add(method, pattern, handler) {
    const keys = [];
    const source = pattern.replace(/:[a-zA-Z]+/g, (key) => {
      keys.push(key.slice(1));
      return '([^/]+)';
    });
    this.#routes.push({ method, regex: new RegExp(`^${source}$`), keys, handler });
    return this;
  }
  get(pattern, handler) { return this.add('GET', pattern, handler); }
  post(pattern, handler) { return this.add('POST', pattern, handler); }
  put(pattern, handler) { return this.add('PUT', pattern, handler); }
  delete(pattern, handler) { return this.add('DELETE', pattern, handler); }

  // Returns true when a route handled the request.
  async handle(req, res, url) {
    let pathMatched = false;
    for (const route of this.#routes) {
      const match = route.regex.exec(url.pathname);
      if (!match) continue;
      pathMatched = true;
      if (route.method !== req.method) continue;
      const params = {};
      try {
        route.keys.forEach((key, index) => { params[key] = decodeURIComponent(match[index + 1]); });
      } catch {
        throw new HttpError(400, 'Malformed URL');
      }
      const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readJson(req);
      const result = await route.handler({ req, res, url, params, query: url.searchParams, body });
      if (!res.headersSent && result !== undefined) sendJson(res, 200, result);
      return true;
    }
    if (pathMatched) throw new HttpError(405, 'Method not allowed');
    return false;
  }
}

// Browsers attach Origin to cross-site requests. Refusing foreign origins on
// state-changing calls keeps other web pages from driving a LAN-only service.
export function assertSameOrigin(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return;
  const origin = req.headers.origin;
  if (origin) {
    let originHost = '';
    try { originHost = new URL(origin).host; } catch {}
    if (!originHost || originHost !== req.headers.host) throw new HttpError(403, 'Cross-origin requests are not allowed');
  }
  const type = req.headers['content-type'] || '';
  const hasBody = Number(req.headers['content-length'] || 0) > 0 || req.headers['transfer-encoding'];
  if (hasBody && !type.startsWith('application/json')) throw new HttpError(415, 'Use Content-Type: application/json');
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json', '.webmanifest': 'application/manifest+json',
};

export async function sendFile(req, res, file, { immutable = false, type } = {}) {
  let stat;
  try {
    stat = await fs.promises.stat(file);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    return false;
  }
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': type || MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    ETag: etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  await new Promise((resolve) => {
    const stream = fs.createReadStream(file);
    stream.on('error', () => { res.destroy(); resolve(); });
    res.on('close', resolve);
    stream.pipe(res);
  });
  return true;
}

// Serves the built web UI. Unknown paths fall back to index.html so client-side
// routes such as /installs survive a reload.
// A file as a download, for package files of any size: streamed in 1 MiB
// reads, with one byte range per request so browsers can pause and resume
// (Range, If-Range), and HEAD.
export async function sendDownload(req, res, file, name) {
  let stat;
  try {
    stat = await fs.promises.stat(file);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    throw new HttpError(404, 'The package file is no longer on the disk');
  }
  const size = stat.size;
  const etag = `"${size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const modified = stat.mtime.toUTCString();
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': contentDisposition(name),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    ETag: etag,
    'Last-Modified': modified,
  };
  let start = 0;
  let end = size - 1;
  let status = 200;
  // If-Range: resume only if the file is still the one the browser started.
  const ifRange = req.headers['if-range'];
  if (req.headers.range && (!ifRange || ifRange === etag || ifRange === modified)) {
    const range = parseRange(req.headers.range, size);
    if (range === 'unsatisfiable') {
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': 0 });
      res.end();
      return;
    }
    if (range) {
      [start, end] = range;
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
  }
  headers['Content-Length'] = size ? end - start + 1 : 0;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !size) {
    res.end();
    return;
  }
  await new Promise((resolve) => {
    const stream = fs.createReadStream(file, { start, end, highWaterMark: 1024 * 1024 });
    stream.on('error', () => {
      res.destroy();
      resolve();
    });
    res.on('close', () => {
      stream.destroy();
      resolve();
    });
    stream.pipe(res);
  });
}

// One range of bytes. Several ranges or a malformed header mean the whole
// file (allowed by RFC 9110); a range past the end can't be served.
export function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const length = Number(match[2]);
    if (!length || !size) return 'unsatisfiable';
    return [Math.max(0, size - length), size - 1];
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (match[2] && end < start) return null;
  if (start >= size) return 'unsatisfiable';
  return [start, Math.min(end, size - 1)];
}

// The file's own name: as is for browsers that read filename* (RFC 6266),
// and an ASCII stand-in for the others.
export function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export async function serveStatic(req, res, url, webDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  let relative;
  try { relative = decodeURIComponent(url.pathname); } catch { return false; }
  const target = path.join(webDir, path.normalize(relative));
  if (!target.startsWith(webDir)) return false;
  if (relative !== '/' && await sendFile(req, res, target, { immutable: relative.startsWith('/assets/') })) return true;
  if (path.extname(relative) && relative !== '/') return false;
  return sendFile(req, res, path.join(webDir, 'index.html'));
}

// Fan-out of named JSON events to every connected browser. Each stream
// belongs to a role; `allow(role, name)` decides which events it gets.
export class EventHub {
  #clients = new Map(); // response -> role
  #heartbeat;
  #allow;
  onAudience = null; // called with true when the first client connects, false when the last leaves

  constructor({ allow = () => true } = {}) {
    this.#allow = allow;
    this.#heartbeat = setInterval(() => {
      for (const res of this.#clients.keys()) res.write(': keep-alive\n\n');
    }, 20000);
    this.#heartbeat.unref();
  }

  attach(req, res, initialEvents = [], role = null) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    for (const [name, payload] of initialEvents) {
      if (this.#allow(role, name)) res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
    }
    this.#clients.set(res, role);
    if (this.#clients.size === 1) this.onAudience?.(true);
    req.on('close', () => {
      this.#clients.delete(res);
      if (this.#clients.size === 0) this.onAudience?.(false);
    });
  }

  send(name, payload) {
    if (!this.#clients.size) return;
    const frame = `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const [res, role] of this.#clients) if (this.#allow(role, name)) res.write(frame);
  }

  // Ends every stream; browsers reconnect by themselves, and have to pass the
  // same checks as any new request.
  drop() {
    for (const res of this.#clients.keys()) res.end();
    this.#clients.clear();
    this.onAudience?.(false);
  }

  close() {
    clearInterval(this.#heartbeat);
    for (const res of this.#clients.keys()) res.end();
    this.#clients.clear();
  }
}
