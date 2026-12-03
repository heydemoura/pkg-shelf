// The parts of the desktop app that don't need Electron, so the tests can
// run them (test/desktop.test.mjs).
import os from 'node:os';
import path from 'node:path';

// Where the desktop app keeps its files. The same folders the first
// Windows and Linux builds used, so their data carries over:
//   Windows  %LOCALAPPDATA%\PKG Shelf          data in ...\data
//   Linux    ~/.local/share/pkg-shelf          data right there
export function homeFolder(env = process.env, platform = process.platform) {
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(os.homedir(), 'AppData', 'Local'), 'PKG Shelf');
  if (platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'PKG Shelf');
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'pkg-shelf');
}

export function dataFolder(home, platform = process.platform) {
  return platform === 'win32' ? path.win32.join(home, 'data') : home;
}

const WITH_VALUE = new Set(['--host', '--port', '--data', '--library', '--trust-proxy']);

// PKG Shelf's own options from the app's command line (see server/config.js),
// plus its data folder unless one is given. Electron's and Chromium's own
// switches are theirs.
export function serverArguments(argv, { env = process.env, data }) {
  const result = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const flag = arg.split('=')[0];
    if (arg === '--clear-password') result.push(arg);
    else if (WITH_VALUE.has(flag) && arg.includes('=')) result.push(arg);
    else if (WITH_VALUE.has(arg) && i + 1 < argv.length) result.push(arg, argv[++i]);
  }
  if (!result.some((arg) => arg === '--data' || arg.startsWith('--data=')) && !env.PKGSHELF_DATA) result.push('--data', data);
  return result;
}

// Ports to try: the configured one, the next ten, then any free one. Another
// PKG Shelf (a server install, a container) may already use 8833.
export function portsToTry(port) {
  return port === 0 ? [0] : [...Array.from({ length: 11 }, (_, i) => port + i).filter((value) => value <= 65535), 0];
}

// The window where it was last time, if that is still on a screen; never
// bigger than the screen it opens on (a new window: the main one).
export function windowBounds(saved, screens, size = { width: 1280, height: 860 }) {
  const fit = (area, width, height) => ({ width: Math.min(Math.max(420, Math.round(width)), area.width), height: Math.min(Math.max(560, Math.round(height)), area.height) });
  const main = screens[0] || { x: 0, y: 0, width: size.width, height: size.height };
  if (!saved || !Number.isFinite(saved.width) || !Number.isFinite(saved.height)) return fit(main, size.width, size.height);
  const home = Number.isFinite(saved.x) && Number.isFinite(saved.y) && screens.find((area) => (
    saved.x >= area.x - 8 && saved.y >= area.y - 8
    && saved.x + Math.min(saved.width, 200) <= area.x + area.width && saved.y + 40 <= area.y + area.height
  ));
  return home ? { ...fit(home, saved.width, saved.height), x: Math.round(saved.x), y: Math.round(saved.y) } : fit(main, saved.width, saved.height);
}

// Addresses other devices on the network can open PKG Shelf at.
export function networkAddresses(port, interfaces = os.networkInterfaces()) {
  const result = [];
  for (const list of Object.values(interfaces)) {
    for (const entry of list || []) if (entry.family === 'IPv4' && !entry.internal) result.push(`http://${entry.address}:${port}`);
  }
  return result;
}

// Install states during which quitting interrupts something (server/installs).
export const BUSY_STATES = new Set(['checking', 'waiting', 'preparing', 'installing', 'canceling']);
