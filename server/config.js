// Runtime configuration: CLI flags win over environment variables, which win over defaults.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { HLTB_URL } from './hltb/client.js';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PACKAGE = JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));

const HELP = `PKG Shelf ${PACKAGE.version} - FPKG library with direct install to PKG Manager consoles

Usage: pkg-shelf [options]

  --host <addr>      Address to listen on            (PKGSHELF_HOST, default 0.0.0.0)
  --port <port>      Port to listen on               (PKGSHELF_PORT, default 8833)
  --data <dir>       Where settings, cache and icons are kept
                                                     (PKGSHELF_DATA, default ./data)
  --library <dir>    Add a library folder on first start (repeatable)
                                                     (PKGSHELF_LIBRARY, separated by "${path.delimiter}")
  --web <dir>        Serve the web UI from this folder (default web/dist)
  --clear-password   Remove the password (if you forgot it) and exit
  --desktop          Run as a desktop app: open PKG Shelf in the browser, open it
                     again if PKG Shelf is already running, offer Stop in Settings
  --no-open          With --desktop, don't open the browser
  --trust-proxy <ip> A reverse proxy in front of PKG Shelf (repeatable): wrong
                     passwords are then counted per visitor (X-Forwarded-For)
                                                     (PKGSHELF_TRUST_PROXY, separated by commas)
  -h, --help         Show this help

  Game lengths are looked up on HowLongToBeat (PKGSHELF_HLTB_URL,
  default ${HLTB_URL}); turn them off in Settings.
`;

export function loadConfig(argv = process.argv.slice(2), env = process.env) {
  const flags = { library: [], trustProxy: [], clearPassword: false, desktop: false, open: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(HELP);
      process.exit(0);
    }
    if (arg === '--clear-password' || arg === '--desktop' || arg === '--no-open') {
      if (arg === '--clear-password') flags.clearPassword = true;
      else if (arg === '--desktop') flags.desktop = true;
      else flags.open = false;
      continue;
    }
    const match = /^--(host|port|data|library|web|trust-proxy)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`Unknown option: ${arg}\n\n${HELP}`);
    const value = match[2] ?? argv[++i];
    if (value === undefined) throw new Error(`Option --${match[1]} needs a value`);
    if (match[1] === 'library') flags.library.push(value);
    else if (match[1] === 'trust-proxy') flags.trustProxy.push(value);
    else flags[match[1]] = value;
  }
  const port = Number(flags.port ?? env.PKGSHELF_PORT ?? 8833);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${flags.port ?? env.PKGSHELF_PORT}`);
  const envLibrary = (env.PKGSHELF_LIBRARY || '').split(path.delimiter).filter(Boolean);
  return {
    host: flags.host ?? env.PKGSHELF_HOST ?? '0.0.0.0',
    port,
    dataDir: path.resolve(flags.data ?? env.PKGSHELF_DATA ?? path.join(PROJECT_ROOT, 'data')),
    webDir: path.resolve(flags.web ?? path.join(PROJECT_ROOT, 'web', 'dist')),
    initialLibraryPaths: [...flags.library, ...envLibrary].map((entry) => path.resolve(entry)),
    version: PACKAGE.version,
    clearPassword: flags.clearPassword,
    desktop: flags.desktop,
    open: flags.desktop && flags.open,
    trustProxy: [...flags.trustProxy, ...String(env.PKGSHELF_TRUST_PROXY || '').split(/[\s,]+/)].map((entry) => entry.trim()).filter(Boolean),
    hltbUrl: env.PKGSHELF_HLTB_URL ?? HLTB_URL, // empty: never look anything up
  };
}
