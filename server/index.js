#!/usr/bin/env node
// PKG Shelf entry point. (The desktop app starts the server itself: desktop/main.mjs.)
import os from 'node:os';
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

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  if (config.clearPassword) {
    const had = new Auth({ dataDir: config.dataDir }).clearPassword();
    console.log(had ? `Password removed (${config.dataDir}). PKG Shelf is open again.` : 'No password was set.');
    return;
  }
  const app = await createApp(config);
  let address;
  try {
    address = await app.listen();
  } catch (error) {
    console.error(error.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Pick another one with --port.` : `Cannot start: ${error.message}`);
    process.exit(1);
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
  // SIGHUP: the terminal (on Windows, the console window) was closed. SIGBREAK: Ctrl+Break on Windows.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, shutdown);
}

main().catch((error) => {
  console.error(`PKG Shelf could not start: ${error.stack || error.message}`);
  process.exit(1);
});
