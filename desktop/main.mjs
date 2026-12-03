// PKG Shelf as a desktop app: Electron runs the PKG Shelf server in its main
// process and shows it in a window of its own. Closing the window quits PKG
// Shelf; starting the app again brings the window back. Built by
// desktop/build.mjs into a Windows installer and a Linux AppImage.
//
// Other devices on the network (a phone) can still open PKG Shelf in their
// browser while the app runs, as with any PKG Shelf install.
import { app, BrowserWindow, Menu, dialog, ipcMain, screen, session, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUSY_STATES, dataFolder, homeFolder, networkAddresses, portsToTry, serverArguments, windowBounds } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = homeFolder();
const WINDOW_FILE = path.join(HOME, 'window.json');
const LOG_FILE = path.join(HOME, 'pkg-shelf.log');
const BACKGROUND = '#0a0a0f'; // web/src/index.css, so the window never flashes white

let shelf = null; // the server (server/app.js)
let origin = ''; // http://127.0.0.1:<port>
let port = 0;
let window = null;
let quitting = false;

app.setName('PKG Shelf');
app.setAppUserModelId('io.github.heydemoura.pkgshelf');
fs.mkdirSync(HOME, { recursive: true });
app.setPath('userData', path.join(HOME, 'electron')); // Electron's own files, next to PKG Shelf's

// The packaged app has no terminal: what PKG Shelf prints goes to a log file
// too (the last megabyte).
function keepLog() {
  try {
    if (fs.statSync(LOG_FILE).size > 1024 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
  } catch {}
  for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...parts) => {
      original(...parts);
      const line = parts.map((part) => (part instanceof Error ? part.stack : typeof part === 'string' ? part : JSON.stringify(part))).join(' ');
      try { fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`); } catch {}
    };
  }
}

// The first Windows build (0.1.0-rc.1) unpacked a copy of itself into
// <home>\app\<build>; the desktop app doesn't need it. Data is elsewhere.
function removeOldCopies() {
  const old = path.join(HOME, 'app');
  try {
    const builds = fs.readdirSync(old);
    if (builds.every((build) => fs.existsSync(path.join(old, build, '.complete')) || build.endsWith('.tmp'))) {
      fs.rmSync(old, { recursive: true, force: true });
      console.log(`Removed the copy the first Windows build had unpacked: ${old}`);
    }
  } catch {}
}

function showWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function saveBounds() {
  if (!window) return;
  const bounds = window.getNormalBounds();
  try { fs.writeFileSync(WINDOW_FILE, JSON.stringify({ ...bounds, maximized: window.isMaximized() })); } catch {}
}

const local = (url) => {
  try { return new URL(url).origin === origin; } catch { return false; }
};

function menu() {
  const template = [
    {
      label: 'PKG Shelf',
      submenu: [
        { label: 'Open in Browser', click: () => shell.openExternal(`http://localhost:${port}/`) },
        { type: 'separator' },
        { role: 'quit', label: 'Quit PKG Shelf' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  const saved = readJson(WINDOW_FILE);
  const main = screen.getPrimaryDisplay();
  const others = screen.getAllDisplays().filter((display) => display.id !== main.id);
  const bounds = windowBounds(saved, [main, ...others].map((display) => display.workArea));
  window = new BrowserWindow({
    ...bounds,
    minWidth: 420,
    minHeight: 560,
    title: 'PKG Shelf',
    icon: path.join(HERE, 'icons', 'pkg-shelf.png'),
    backgroundColor: BACKGROUND,
    autoHideMenuBar: true, // the page has its own navigation; Alt shows the menu
    show: false,
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  if (saved?.maximized) window.maximize();
  window.once('ready-to-show', () => window.show());

  // Links to other sites (HowLongToBeat, PKG Manager) open in the browser.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (local(url)) return;
    event.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });

  // Closing the window quits PKG Shelf: ask first while installs are running.
  window.on('close', (event) => {
    saveBounds();
    if (quitting || !shelf) return;
    const busy = shelf.installs.list().some((job) => BUSY_STATES.has(job.state));
    if (!busy) return;
    const choice = dialog.showMessageBoxSync(window, {
      type: 'question',
      buttons: ['Keep PKG Shelf open', 'Quit'],
      defaultId: 0,
      cancelId: 0,
      title: 'PKG Shelf',
      message: 'Installs are still running',
      detail: 'Quitting PKG Shelf stops them. The console cancels an interrupted install by itself, and you can retry it later.',
    });
    if (choice === 0) event.preventDefault();
  });
  window.on('closed', () => { window = null; });
  window.loadURL(`${origin}/`);
}

// The server, on the configured port or the next free one.
async function startServer() {
  const { loadConfig } = await import('../server/config.js');
  const { createApp } = await import('../server/app.js');
  const config = loadConfig(serverArguments(process.argv.slice(app.isPackaged ? 1 : 2), { data: dataFolder(HOME) }));
  if (config.clearPassword) {
    const { Auth } = await import('../server/auth.js');
    const had = new Auth({ dataDir: config.dataDir }).clearPassword();
    await dialog.showMessageBox({ type: 'info', title: 'PKG Shelf', message: had ? 'The password was removed. PKG Shelf is open again.' : 'No password was set.' });
    return null;
  }
  shelf = await createApp(config);
  let lastError;
  for (const candidate of portsToTry(config.port)) {
    config.port = candidate;
    try {
      const address = await shelf.listen();
      port = address.port;
      origin = `http://127.0.0.1:${port}`;
      console.log(`PKG Shelf ${config.version} (desktop app), http://localhost:${port}, data: ${config.dataDir}`);
      return config;
    } catch (error) {
      lastError = error;
      if (error.code !== 'EADDRINUSE') break;
    }
  }
  throw lastError;
}

async function stopServer() {
  if (!shelf) return;
  const current = shelf;
  shelf = null;
  await current.close().catch((error) => console.error(`Stopping: ${error.message}`));
}

ipcMain.handle('pkgshelf:addresses', () => networkAddresses(port));
ipcMain.handle('pkgshelf:open-in-browser', () => shell.openExternal(`http://localhost:${port}/`));

if (!app.requestSingleInstanceLock()) {
  app.quit(); // the app is already running; the running one shows its window
} else {
  app.on('second-instance', showWindow);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (event) => {
    if (quitting) return;
    quitting = true;
    saveBounds();
    event.preventDefault();
    stopServer().finally(() => app.exit(0));
  });
  // A terminal's Ctrl+C, a service manager's stop.
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.quit());

  app.whenReady().then(async () => {
    keepLog();
    removeOldCopies();
    // Packages saved through the app go to Downloads, after asking where.
    session.defaultSession.on('will-download', (event, item) => {
      item.setSaveDialogOptions({ title: 'Save package', defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
    });
    menu();
    try {
      if (!await startServer()) {
        app.exit(0);
        return;
      }
    } catch (error) {
      console.error(error);
      dialog.showErrorBox('PKG Shelf could not start', `${error.message}\n\nDetails are in ${LOG_FILE}`);
      app.exit(1);
      return;
    }
    createWindow();
  });
}
