#!/usr/bin/env node
// PKG Shelf entry point.
import http from 'node:http';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { Auth } from './auth.js';

function lanAddresses() {
  const result = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) if (entry.family === 'IPv4' && !entry.internal) result.push(entry.address);
  }
  return result;
}

// Opens a page in the default browser, without waiting for it.
function openBrowser(url) {
  const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  const fallback = () => console.log(`Open ${url} in your browser.`);
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', fallback);
    child.unref();
  } catch {
    fallback();
  }
}

// Whether PKG Shelf already answers on this port: the app started twice.
function runningAt(port) {
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/api/auth', timeout: 2000 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try { resolve(typeof JSON.parse(body).enabled === 'boolean'); } catch { resolve(false); }
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

// Started by double-clicking (the Windows app sets PKGSHELF_PAUSE_ON_ERROR):
// keep the window open long enough to read why PKG Shelf could not start.
// Started from a Linux app menu (the AppImage sets PKGSHELF_NOTIFY_ERRORS):
// there is no window at all, so say it in a notification.
async function fail(message, code = 1) {
  console.error(message);
  if (process.env.PKGSHELF_NOTIFY_ERRORS === '1' && !process.stdout.isTTY) {
    try { spawnSync('notify-send', ['--app-name=PKG Shelf', 'PKG Shelf could not start', message.split('\n')[0]], { stdio: 'ignore', timeout: 5000 }); } catch {}
  }
  if (process.env.PKGSHELF_PAUSE_ON_ERROR === '1' && process.stdin.isTTY) {
    process.stdout.write('\nPress Enter to close this window.');
    await new Promise((resolve) => {
      process.stdin.resume();
      process.stdin.once('data', resolve);
    });
  }
  process.exit(code);
}

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    await fail(error.message, 2);
  }
  if (config.clearPassword) {
    const had = new Auth({ dataDir: config.dataDir }).clearPassword();
    console.log(had ? `Password removed (${config.dataDir}). PKG Shelf is open again.` : 'No password was set.');
    return;
  }
  const local = (port) => `http://localhost:${port}`;
  // Started again while it runs (a second click on the app): show the running one.
  if (config.desktop && config.port && await runningAt(config.port)) {
    console.log(`PKG Shelf is already running: ${local(config.port)}`);
    if (config.open) openBrowser(local(config.port));
    return;
  }
  const app = await createApp(config);
  let address;
  try {
    address = await app.listen();
  } catch (error) {
    await fail(error.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Pick another one with --port.` : `Cannot start: ${error.message}`);
  }
  const hosts = config.host === '0.0.0.0' || config.host === '::' ? ['localhost', ...lanAddresses()] : [config.host];
  console.log(`PKG Shelf ${config.version}`);
  for (const host of hosts) console.log(`  http://${host}:${address.port}`);
  console.log(`  data: ${config.dataDir}`);

  let closing = false;
  const shutdown = async () => {
    if (closing) process.exit(1);
    closing = true;
    console.log('\nStopping...');
    await app.close().catch((error) => console.error(error.message));
    process.exit(0);
  };
  // SIGHUP: the terminal (or, on Windows, the console window) was closed.
  // SIGBREAK: Ctrl+Break on Windows.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, shutdown);
  app.onStop = shutdown; // Settings > Stop PKG Shelf (desktop apps)

  if (config.desktop) {
    console.log(`\nLeave this running while you use PKG Shelf. To stop it, use Settings > Stop PKG Shelf${process.stdout.isTTY ? ', close this window or press Ctrl+C' : ''}.`);
    if (config.open) openBrowser(local(address.port));
  }
}

main().catch((error) => fail(`PKG Shelf could not start: ${error.stack || error.message}`));
