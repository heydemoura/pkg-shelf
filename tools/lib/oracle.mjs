// SPDX-License-Identifier: GPL-3.0-or-later
//
// Native oracles: unmodified C sources of itsPLK's PKG Manager compiled for the
// host, so tests can compare this project's fixtures and ports against the
// real implementation instead of against an opinion of it.
//
//   parser oracle  tools/lib/pkg-oracle.c       + upstream src/pkg_parser.c
//   cache oracle   tools/lib/live-oracle.c      + upstream src/ws_stream.c
//   console        tools/lib/upstream-harness.c + the upstream queue, installer,
//                  upload transport and friends (see tools/lib/upstream-diff.mjs)
//
// All need a C compiler and a checkout of itsPLK/ps5-pkg-manager
// (PKG_MANAGER_SRC, default ~/ref/ps5-pkg-manager); callers skip when either
// is missing. Binaries are cached under .cache/oracle/, keyed by a hash of
// every source that went into them.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

/** Upstream checkout containing the given files, or null. */
export function findUpstream(files = ['src/pkg_parser.c', 'include/pkg_parser.h']) {
  const candidates = [process.env.PKG_MANAGER_SRC, path.join(os.homedir(), 'ref', 'ps5-pkg-manager')].filter(Boolean);
  for (const dir of candidates) {
    if (files.every((file) => fs.existsSync(path.join(dir, file)))) return dir;
  }
  return null;
}

function findCompiler() {
  for (const cc of [process.env.CC, 'cc', 'gcc', 'clang'].filter(Boolean)) {
    const probe = spawnSync(cc, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return cc;
  }
  return null;
}

/** Compile `name` once per distinct set of inputs. */
function compile(name, upstreamFiles, makeArgs, optimise = '-O2') {
  const upstream = findUpstream(upstreamFiles);
  if (!upstream) return { skip: 'no PKG Manager checkout (set PKG_MANAGER_SRC)' };
  const cc = findCompiler();
  if (!cc) return { skip: 'no C compiler (cc) available' };
  const source = path.join(HERE, `${name}.c`);
  const digest = crypto.createHash('sha256');
  for (const file of [source, ...upstreamFiles.map((file) => path.join(upstream, file))]) digest.update(fs.readFileSync(file));
  const outDir = path.join(ROOT, '.cache', 'oracle');
  const bin = path.join(outDir, `${name}-${digest.digest('hex').slice(0, 16)}`);
  if (!fs.existsSync(bin)) {
    fs.mkdirSync(outDir, { recursive: true });
    const temp = `${bin}.${process.pid}.tmp`;
    const build = spawnSync(cc, [optimise, '-w', '-D_FILE_OFFSET_BITS=64', `-I${path.join(upstream, 'include')}`, '-o', temp, source, ...makeArgs(upstream)], { encoding: 'utf8' });
    if (build.status !== 0) {
      return { skip: `${name} build failed: ${(build.stderr || build.error?.message || '').trim().split('\n').slice(-3).join(' | ')}` };
    }
    fs.renameSync(temp, bin); // atomic: concurrent test processes may race here
  }
  return { bin, upstream };
}

function run(bin, args, input) {
  const result = spawnSync(bin, args, { encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${path.basename(bin)} failed: ${result.stderr || result.error?.message}`);
  return result.stdout.split('\n').filter((line) => line.trim());
}

/**
 * The upstream package parser as a command-line tool.
 * @returns {{bin: string, upstream: string} | {skip: string}}
 */
export function buildOracle() {
  return compile('pkg-oracle', ['src/pkg_parser.c', 'include/pkg_parser.h', 'include/multipart.h', 'include/smb_client.h'],
    (upstream) => [path.join(upstream, 'src', 'pkg_parser.c')]);
}

/** Parse files with the upstream parser. Returns one object per path, in order. */
export function runOracle(bin, paths) {
  const results = [];
  for (let i = 0; i < paths.length; i += 64) results.push(...run(bin, paths.slice(i, i + 64)).map((line) => JSON.parse(line)));
  return results;
}

/**
 * The upstream live-session cache, driven by a script (see live-oracle.c).
 * @returns {{bin: string, upstream: string} | {skip: string}}
 */
export function buildLiveOracle() {
  return compile('live-oracle', ['src/ws_stream.c', 'include/ws_stream.h', 'include/stream_debug_log.h', 'include/installer.h', 'include/pkg_parser.h'],
    (upstream) => [`-DUPSTREAM_WS_STREAM="${path.join(upstream, 'src', 'ws_stream.c')}"`, '-lpthread']);
}

/** Run a script of cache operations; returns one state line per operation. */
export function runLiveOracle(bin, script) {
  return run(bin, [], `${script.join('\n')}\n`);
}

const HARNESS_SOURCES = ['multipart.c', 'pkg_parser.c', 'pkg_scanner.c', 'pkg_cache.c', 'miniz.c', 'debug_log_retention.c', 'installer.c',
  'install_queue.c', 'stream_server.c', 'stream_debug_log.c', 'notification.c', 'app_info.c', 'icon_blurhash.c', 'ws_upload.c',
  'ws_stream.c', 'sqlite3.c'];

/**
 * The console side of Direct Install built from upstream sources (see
 * upstream-harness.c). The first build takes a while because of SQLite.
 * @returns {{bin: string, upstream: string} | {skip: string}}
 */
export function buildUpstreamHarness() {
  return compile('upstream-harness', [...HARNESS_SOURCES.map((file) => `src/${file}`), 'include/install_queue.h', 'include/ws_upload.h'],
    (upstream) => ['-DSQLITE_OMIT_LOAD_EXTENSION', '-DSQLITE_THREADSAFE=2', '-DSQLITE_OMIT_WAL', '-DPKGMGR_BUILD_COMMIT="host"', '-DPKGMGR_BUILD_DATE="host"',
      ...HARNESS_SOURCES.map((file) => path.join(upstream, 'src', file)), '-lpthread', '-lm', '-ldl'], '-O1');
}
