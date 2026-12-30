// Wires the catalogue, console registry and install queue to the HTTP API.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from './store.js';
import { Router, EventHub, HttpError, sendJson, sendFile, sendDownload, serveStatic, assertSameOrigin } from './http.js';
import { Library, PACKAGE_FILE } from './library/library.js';
import { KeyStore } from './switch/keys.js';
import { ConsoleRegistry } from './consoles/registry.js';
import { InstallManager } from './installs/manager.js';
import { createPkgParser, UPSTREAM } from './parser/index.js';
import { TrophyCollector } from './trophies/collector.js';
import { Uninstaller } from './uninstall/index.js';
import { HltbService } from './hltb/index.js';
import { HltbClient } from './hltb/client.js';
import { Auth } from './auth.js';

const SCAN_INTERVALS = [0, 5, 10, 30, 60, 360, 1440];
// API routes that work without a session when a password is set.
const OPEN_ROUTES = new Set(['/api/auth', '/api/auth/login', '/api/auth/logout']);
// All a guest may use: the library, its package files and how long the
// games take to beat. Nothing about consoles, installs or trophies;
// everything else answers 403.
const GUEST_ROUTES = [
  ['GET', /^\/api\/meta$/],
  ['GET', /^\/api\/library$/],
  ['GET', /^\/api\/hltb$/],
  ['GET', /^\/api\/hltb\/[^/]+$/],
  ['GET', /^\/api\/icons\/[^/]+$/],
  ['GET', /^\/api\/packages\/[^/]+\/download$/],
  ['HEAD', /^\/api\/packages\/[^/]+\/download$/],
  ['GET', /^\/api\/events$/],
];
const GUEST_EVENTS = new Set(['library', 'hltb']);
const guestMay = (method, pathname) => GUEST_ROUTES.some(([allowed, pattern]) => allowed === method && pattern.test(pathname));
// Automatic trophy sync, in minutes (0 = only when asked).
const TROPHY_SYNC_INTERVALS = [0, 5, 15, 30, 60];

async function normalizeLibraryPaths(input) {
  if (!Array.isArray(input)) throw new HttpError(400, 'libraryPaths must be a list of folders');
  if (input.length > 32) throw new HttpError(400, 'Too many library folders');
  const result = [];
  for (const raw of input) {
    if (typeof raw !== 'string' || !raw.trim()) throw new HttpError(400, 'Folder paths must be text');
    if (!path.isAbsolute(raw.trim())) throw new HttpError(400, `Use an absolute path: ${raw}`);
    const folder = path.resolve(raw.trim());
    let stat = null;
    try { stat = await fs.promises.stat(folder); } catch {}
    if (!stat?.isDirectory()) throw new HttpError(400, `Folder not found: ${folder}`);
    if (!result.includes(folder)) result.push(folder);
  }
  return result;
}

// Where browsing can start over: the drives on Windows, / elsewhere.
async function fileSystemRoots() {
  if (process.platform !== 'win32') return ['/'];
  const drives = [];
  for (let code = 65; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    try {
      await fs.promises.access(drive);
      drives.push(drive);
    } catch {}
  }
  return drives;
}

// Windows keeps its own housekeeping folders at the top of every drive.
const HIDDEN_ON_WINDOWS = /^(\$|System Volume Information$)/i;

async function browseFolder(requested) {
  const folder = path.resolve(requested || os.homedir());
  let handle;
  try {
    handle = await fs.promises.opendir(folder);
  } catch (error) {
    throw new HttpError(error.code === 'ENOENT' ? 404 : 400, error.code === 'EACCES' ? 'No permission to read this folder' : `Cannot open ${folder}`);
  }
  const folders = [];
  let packages = 0;
  for await (const entry of handle) {
    if (entry.name.startsWith('.') || (process.platform === 'win32' && HIDDEN_ON_WINDOWS.test(entry.name))) continue;
    let directory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try { directory = (await fs.promises.stat(path.join(folder, entry.name))).isDirectory(); } catch { continue; }
      // Links to folders that can't be read are dead ends: Windows' old
      // compatibility links ("Application Data", "Documents and Settings").
      if (directory) {
        try { await (await fs.promises.opendir(path.join(folder, entry.name))).close(); } catch { continue; }
      }
    }
    if (directory) folders.push({ name: entry.name, path: path.join(folder, entry.name) });
    else if (PACKAGE_FILE.test(entry.name)) packages++;
    if (folders.length >= 2000) break;
  }
  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const parent = path.dirname(folder);
  return { path: folder, parent: parent === folder ? null : parent, folders, packages, roots: await fileSystemRoots() };
}

// `overrides.parser` lets tests and tools wrap or replace the package parser.
export async function createApp(config, overrides = {}) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const settings = new JsonStore(path.join(config.dataDir, 'settings.json'), { libraryPaths: [], scanIntervalMinutes: 10, trophySyncMinutes: 15, hltbEnabled: true, switchKeysPath: '' });
  if (!settings.data.libraryPaths.length && config.initialLibraryPaths?.length) {
    settings.data.libraryPaths = [...new Set(config.initialLibraryPaths)];
    settings.touch();
  }

  const parser = overrides.parser || await createPkgParser();
  // Settings win over --switch-keys, which wins over the usual places (switch/keys.js).
  const switchKeys = new KeyStore({ dataDir: config.dataDir, configured: () => settings.data.switchKeysPath || config.switchKeys || '' });
  const library = new Library({ dataDir: config.dataDir, parser, parserInfo: UPSTREAM, settings, switchKeys });
  const consoles = new ConsoleRegistry({ dataDir: config.dataDir, library });
  const installs = new InstallManager({ dataDir: config.dataDir, library, consoles });
  const trophies = new TrophyCollector({ dataDir: config.dataDir, consoles });
  const uninstaller = new Uninstaller({ consoles, installs, library, ...overrides.uninstall });
  // Without config.hltbUrl (tests, demos) nothing is looked up.
  const hltb = new HltbService({ dataDir: config.dataDir, library, settings, client: config.hltbUrl ? new HltbClient({ baseUrl: config.hltbUrl, userAgent: `PKG-Shelf/${config.version}` }) : null, ...overrides.hltb });
  // Installs queued while a console uninstalls a game wait for it to finish.
  installs.hold = (consoleId) => uninstaller.running(consoleId);
  // A Switch or PS4 that is receiving a game is not disturbed by status checks.
  consoles.inUse = (consoleId) => installs.connected(consoleId);
  const hub = new EventHub({ allow: (role, event) => role !== 'guest' || GUEST_EVENTS.has(event) });
  const auth = new Auth({ dataDir: config.dataDir, trustProxy: config.trustProxy || [], ...overrides.auth });
  // A new or removed password ends every live stream; other browsers then have to sign in again.
  auth.onChange = () => hub.drop();
  hub.onAudience = (present) => consoles.setWatched(present);

  let progressTimer = null;
  library.on('change', () => hub.send('library', library.status()));
  library.on('progress', () => {
    if (progressTimer) return;
    progressTimer = setTimeout(() => {
      progressTimer = null;
      hub.send('library', library.status());
    }, 250);
    progressTimer.unref();
  });
  consoles.on('change', () => hub.send('consoles', consoles.list()));
  consoles.on('eligibility', (consoleId) => hub.send('eligibility', { consoleId }));
  installs.on('change', () => hub.send('installs', installs.list()));
  installs.on('progress', (patches) => hub.send('progress', patches));
  trophies.on('change', () => hub.send('trophies', { revision: trophies.revision }));
  trophies.on('progress', (status) => hub.send('trophy-sync', status));
  hltb.on('change', (update) => hub.send('hltb', update));
  uninstaller.on('change', () => {
    hub.send('uninstalls', uninstaller.list());
    for (const entry of consoles.list()) if (!uninstaller.running(entry.id)) installs.resume(entry.id);
  });

  const router = new Router();
  router.get('/api/meta', () => ({
    name: 'PKG Shelf',
    version: config.version,
    platform: process.platform, // for example paths in the interface
    parser: UPSTREAM,
    scanIntervals: SCAN_INTERVALS,
    trophySyncIntervals: TROPHY_SYNC_INTERVALS,
  }));

  // ---- password (see auth.js) ---------------------------------------------------
  router.get('/api/auth', ({ req, res }) => auth.status(req, res));
  router.post('/api/auth/login', ({ req, res, body }) => auth.login(req, res, body.password));
  router.post('/api/auth/logout', ({ req, res }) => auth.logout(req, res));
  router.put('/api/auth/password', ({ req, res, body }) => auth.setPassword(req, res, body));
  router.post('/api/auth/password/remove', ({ req, res, body }) => auth.removePassword(req, res, body));
  router.put('/api/auth/guest-password', ({ req, res, body }) => auth.setGuestPassword(req, res, body));
  router.post('/api/auth/guest-password/remove', ({ req, res, body }) => auth.removeGuestPassword(req, res, body));

  // ---- library -------------------------------------------------------------
  router.get('/api/library', () => library.snapshot());
  router.post('/api/library/scan', () => {
    library.requestScan();
    return library.status();
  });
  // ---- trophies --------------------------------------------------------------
  router.get('/api/trophies', () => trophies.snapshot());
  // `auto: true` asks for a sync only if one is due (see TrophyCollector.sync).
  router.post('/api/consoles/:id/trophies/sync', ({ params, body }) => trophies.sync(params.id, { auto: body?.auto === true }));
  router.get('/api/trophy-icons/:name', async ({ req, res, params }) => {
    const file = trophies.iconFile(params.name.replace(/\.png$/, ''));
    if (!file || !await sendFile(req, res, file, { immutable: true, type: 'image/png' })) throw new HttpError(404, 'Icon not found');
  });

  // ---- how long to beat (see hltb/index.js) ---------------------------------------
  router.get('/api/hltb', () => hltb.snapshot());
  // An admin opening a title moves it to the front of the line if it is due.
  // Guests only read: no other games to pick from, and no effect on lookups.
  router.get('/api/hltb/:titleId', ({ req, params }) => {
    const admin = auth.role(req) === 'admin';
    return hltb.open(params.titleId, { full: admin, prioritize: admin });
  });
  router.post('/api/hltb/:titleId/refresh', ({ params }) => hltb.refresh(params.titleId));
  router.post('/api/hltb/:titleId/search', ({ params, body }) => hltb.search(params.titleId, body?.text));
  // { gameId }: a game from the search results, null for "not on HowLongToBeat", 'auto' to let PKG Shelf pick.
  router.put('/api/hltb/:titleId', ({ params, body }) => {
    const gameId = body?.gameId;
    if (!(gameId === null || gameId === 'auto' || Number.isInteger(gameId))) throw new HttpError(400, 'gameId must be a game ID, null or "auto"');
    return hltb.choose(params.titleId, gameId);
  });

  // The package file itself, for saving through the browser. Only files on
  // the shelf, by package ID: never a path from the request.
  const download = async ({ req, res, params }) => {
    const pkg = library.get(params.id);
    if (!pkg) throw new HttpError(404, 'Package not found');
    await sendDownload(req, res, pkg.path, pkg.filename);
  };
  router.get('/api/packages/:id/download', download);
  router.add('HEAD', '/api/packages/:id/download', download);

  router.get('/api/icons/:name', async ({ req, res, params }) => {
    const file = library.iconFile(params.name.replace(/\.png$/, ''));
    if (!file || !await sendFile(req, res, file, { immutable: true, type: file.endsWith('.jpg') ? 'image/jpeg' : 'image/png' })) throw new HttpError(404, 'Icon not found');
  });

  // ---- settings ------------------------------------------------------------
  const settingsView = () => ({
    libraryPaths: settings.data.libraryPaths,
    scanIntervalMinutes: settings.data.scanIntervalMinutes,
    trophySyncMinutes: settings.data.trophySyncMinutes,
    hltbEnabled: settings.data.hltbEnabled !== false,
    switchKeysPath: settings.data.switchKeysPath || '',
    switchKeys: switchKeys.status(), // whether they were found; never the keys
  });
  router.get('/api/settings', settingsView);
  router.put('/api/settings', async ({ body }) => {
    if (body.libraryPaths !== undefined) settings.data.libraryPaths = await normalizeLibraryPaths(body.libraryPaths);
    if (body.scanIntervalMinutes !== undefined) {
      const minutes = Number(body.scanIntervalMinutes);
      if (!SCAN_INTERVALS.includes(minutes)) throw new HttpError(400, 'Unsupported scan interval');
      settings.data.scanIntervalMinutes = minutes;
    }
    if (body.trophySyncMinutes !== undefined) {
      const minutes = Number(body.trophySyncMinutes);
      if (!TROPHY_SYNC_INTERVALS.includes(minutes)) throw new HttpError(400, 'Unsupported trophy sync interval');
      settings.data.trophySyncMinutes = minutes;
      trophies.setAutoSync(minutes);
    }
    if (body.hltbEnabled !== undefined) {
      if (typeof body.hltbEnabled !== 'boolean') throw new HttpError(400, 'hltbEnabled must be true or false');
      hltb.setEnabled(body.hltbEnabled);
    }
    if (body.switchKeysPath !== undefined) {
      const file = typeof body.switchKeysPath === 'string' ? body.switchKeysPath.trim() : null;
      if (file === null || (file && !path.isAbsolute(file))) throw new HttpError(400, 'Use the absolute path of your prod.keys file');
      settings.data.switchKeysPath = file;
    }
    settings.touch();
    // Library settings start a scan; the trophy and game-length settings must not.
    if (body.libraryPaths !== undefined || body.scanIntervalMinutes !== undefined || body.switchKeysPath !== undefined) library.settingsChanged();
    return settingsView();
  });
  router.get('/api/fs', ({ query }) => browseFolder(query.get('path')));

  // ---- consoles ------------------------------------------------------------
  router.get('/api/consoles', () => consoles.list());
  router.post('/api/consoles', ({ body }) => consoles.add(body));
  router.post('/api/consoles/probe', ({ body }) => consoles.probe(body));
  router.put('/api/consoles/:id', ({ params, body }) => consoles.change(params.id, body));
  router.delete('/api/consoles/:id', ({ params }) => {
    consoles.remove(params.id);
    return { ok: true };
  });
  router.post('/api/consoles/:id/refresh', async ({ params }) => {
    consoles.get(params.id);
    await consoles.refresh(params.id);
    consoles.refreshEligibility(params.id);
    return consoles.get(params.id);
  });
  // DBI can't say what is on a Switch, so PKG Shelf goes by its own installs.
  // This takes a title off that list, for games deleted on the console.
  router.post('/api/consoles/:id/forget', ({ params, body }) => {
    consoles.forgetInstalled(params.id, String(body?.titleId || '').toUpperCase());
    return consoles.eligibility(params.id);
  });
  router.get('/api/consoles/:id/eligibility', ({ params }) => consoles.eligibility(params.id));
  router.post('/api/consoles/:id/eligibility/refresh', ({ params }) => {
    consoles.refreshEligibility(params.id);
    return consoles.eligibility(params.id);
  });

  // ---- uninstalling -----------------------------------------------------------
  router.get('/api/uninstalls', () => uninstaller.list());
  router.post('/api/consoles/:id/uninstall', ({ params, body }) => uninstaller.start(params.id, body?.titleId));

  // ---- installs ------------------------------------------------------------
  router.get('/api/installs', () => ({ jobs: installs.list() }));
  router.post('/api/installs', ({ body }) => installs.enqueue(String(body.consoleId || ''), body.packageIds));
  router.post('/api/installs/clear', () => {
    installs.clearFinished();
    return { ok: true };
  });
  router.post('/api/installs/:id/cancel', ({ params }) => {
    installs.cancel(params.id);
    return { ok: true };
  });
  router.post('/api/installs/:id/retry', ({ params }) => {
    installs.retry(params.id);
    return { ok: true };
  });
  router.delete('/api/installs/:id', ({ params }) => {
    installs.remove(params.id);
    return { ok: true };
  });

  router.get('/api/events', ({ req, res }) => {
    const role = auth.role(req);
    const admin = role !== 'guest';
    hub.attach(req, res, [
      ['library', library.status()],
      ...(admin ? [
        ['consoles', consoles.list()],
        ['installs', installs.list()],
        ['trophies', { revision: trophies.revision }],
        ['uninstalls', uninstaller.list()],
      ] : []),
    ], role);
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) {
        assertSameOrigin(req);
        // With a password set, only the sign-in calls work without a session,
        // and a guest only gets the library and its files.
        if (!OPEN_ROUTES.has(url.pathname)) {
          const role = auth.role(req);
          if (!role) throw new HttpError(401, 'Password required');
          if (role === 'guest' && !guestMay(req.method, url.pathname)) throw new HttpError(403, 'Guests can only browse and download packages');
        }
        if (!await router.handle(req, res, url)) throw new HttpError(404, 'Not found');
        return;
      }
      if (await serveStatic(req, res, url, config.webDir)) return;
      if (!fs.existsSync(path.join(config.webDir, 'index.html'))) {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('PKG Shelf is running, but the web UI has not been built yet. Run "npm run build" and reload.\n');
        return;
      }
      throw new HttpError(404, 'Not found');
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      if (error.extra?.retryAfter) res.setHeader('Retry-After', String(error.extra.retryAfter));
      if (status === 500) console.error(`[http] ${req.method} ${url.pathname}: ${error.stack || error.message}`);
      sendJson(res, status, { error: status === 500 ? 'Internal error' : error.message });
    }
  });

  return {
    server, library, consoles, installs, settings, hltb,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, resolve);
      });
      library.start();
      consoles.start();
      installs.start();
      trophies.setAutoSync(settings.data.trophySyncMinutes);
      hltb.start();
      library.on('change', () => {
        if (!library.scan.scanning) void library.collectIcons(installs.referencedIcons());
      });
      return server.address();
    },
    async close() {
      hub.close();
      hltb.stop();
      await installs.stop();
      consoles.stop();
      await library.stop();
      settings.flushSync();
      trophies.stop();
      trophies.flush();
      await parser.close().catch(() => {});
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
