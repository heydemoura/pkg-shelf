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

  Game lengths are looked up on HowLongToBeat (PKGSHELF_HLTB_URL,
  default ${HLTB_URL}); turn them off in Settings.
  -h, --help         Show this help
`;

export function loadConfig(argv = process.argv.slice(2), env = process.env) {
  const flags = { library: [], clearPassword: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(HELP);
      process.exit(0);
    }
    if (arg === '--clear-password') {
      flags.clearPassword = true;
      continue;
    }
    const match = /^--(host|port|data|library|web)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`Unknown option: ${arg}\n\n${HELP}`);
    const value = match[2] ?? argv[++i];
    if (value === undefined) throw new Error(`Option --${match[1]} needs a value`);
    if (match[1] === 'library') flags.library.push(value);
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
    hltbUrl: env.PKGSHELF_HLTB_URL || HLTB_URL,
  };
}
