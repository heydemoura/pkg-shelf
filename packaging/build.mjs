#!/usr/bin/env node
// Builds PKG Shelf for distribution (see docs/install.md):
//
//   dist/PKG-Shelf-<version>-windows-x64.exe   one program: Node.js with PKG Shelf inside
//   dist/PKG-Shelf-<version>-x86_64.AppImage   Linux: Node.js and PKG Shelf in an AppImage
//   dist/SHA256SUMS
//
// The Docker image is built from the Dockerfile (.github/workflows/release.yml).
//
//   node packaging/build.mjs [--target windows|appimage]... [--version X.Y.Z] [--skip-web]
//
// Runs on Linux x64. Downloads, cached in .cache/dist: Node.js (checked
// against nodejs.org's SHASUMS256.txt) and, for the AppImage, appimagetool
// and the AppImage runtime.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import postject from 'postject';
import * as ResEdit from 'resedit';

// The Node.js inside the apps: the current LTS line.
export const NODE_VERSION = '26.14.0';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache', 'dist');
const DIST = path.join(ROOT, 'dist');
const WORK = path.join(DIST, 'work');
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const APPIMAGETOOL = 'https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage';
const APPIMAGE_RUNTIME = 'https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-x86_64';
export const PACK_MAGIC = 'PKSHPAK1';

const log = (message) => console.log(`[build] ${message}`);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${result.status})`);
  return result;
}

async function download(url, file) {
  if (fs.existsSync(file)) return file;
  log(`downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.part`, Buffer.from(await response.arrayBuffer()));
  fs.renameSync(`${file}.part`, file);
  return file;
}

// One file out of a .zip (enough of the format for nodejs.org's archives).
function unzipOne(zip, wanted) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('not a zip file');
  let entry = zip.readUInt32LE(end + 16);
  const count = zip.readUInt16LE(end + 10);
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(entry + 10);
    const compressed = zip.readUInt32LE(entry + 20);
    const nameLength = zip.readUInt16LE(entry + 28);
    const extraLength = zip.readUInt16LE(entry + 30);
    const commentLength = zip.readUInt16LE(entry + 32);
    const local = zip.readUInt32LE(entry + 42);
    const name = zip.toString('utf8', entry + 46, entry + 46 + nameLength);
    if (name === wanted) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + compressed);
      return method === 0 ? Buffer.from(data) : zlib.inflateRawSync(data);
    }
    entry += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`${wanted} is not in the archive`);
}

// node (Linux x64) or node.exe (Windows x64), with Node's LICENSE, checked
// against SHASUMS256.txt.
async function nodeRuntime(platform) {
  const folder = path.join(CACHE, `node-v${NODE_VERSION}-${platform}`);
  const binary = path.join(folder, platform === 'win-x64' ? 'node.exe' : 'node');
  if (fs.existsSync(binary) && fs.existsSync(path.join(folder, 'LICENSE'))) return { binary, license: path.join(folder, 'LICENSE') };
  const base = `https://nodejs.org/dist/v${NODE_VERSION}`;
  const sums = fs.readFileSync(await download(`${base}/SHASUMS256.txt`, path.join(CACHE, `node-v${NODE_VERSION}-SHASUMS256.txt`)), 'utf8');
  const archiveName = platform === 'win-x64' ? `node-v${NODE_VERSION}-win-x64.zip` : `node-v${NODE_VERSION}-linux-x64.tar.xz`;
  const archive = await download(`${base}/${archiveName}`, path.join(CACHE, archiveName));
  const expected = sums.split('\n').find((line) => line.endsWith(`  ${archiveName}`))?.split(' ')[0];
  const actual = sha256(fs.readFileSync(archive));
  if (!expected || expected !== actual) {
    fs.rmSync(archive, { force: true });
    throw new Error(`${archiveName}: checksum ${actual} does not match nodejs.org (${expected})`);
  }
  fs.mkdirSync(folder, { recursive: true });
  const top = archiveName.replace(/\.(zip|tar\.xz)$/, '');
  if (platform === 'win-x64') {
    const zip = fs.readFileSync(archive);
    fs.writeFileSync(binary, unzipOne(zip, `${top}/node.exe`));
    fs.writeFileSync(path.join(folder, 'LICENSE'), unzipOne(zip, `${top}/LICENSE`));
  } else {
    run('tar', ['-xJf', archive, '-C', folder, '--strip-components=1', `${top}/bin/node`, `${top}/LICENSE`]);
    fs.renameSync(path.join(folder, 'bin', 'node'), binary);
    fs.rmSync(path.join(folder, 'bin'), { recursive: true, force: true });
  }
  return { binary, license: path.join(folder, 'LICENSE') };
}

// The files PKG Shelf needs at run time, in dist/work/app.
function stage(version) {
  const app = path.join(WORK, 'app');
  fs.rmSync(app, { recursive: true, force: true });
  fs.mkdirSync(app, { recursive: true });
  fs.cpSync(path.join(ROOT, 'server'), path.join(app, 'server'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'web', 'dist'), path.join(app, 'web', 'dist'), { recursive: true });
  for (const file of ['LICENSE', 'README.md']) fs.copyFileSync(path.join(ROOT, file), path.join(app, file));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const runtime = { name: pkg.name, version, description: pkg.description, license: pkg.license, private: true, type: pkg.type, engines: pkg.engines };
  fs.writeFileSync(path.join(app, 'package.json'), `${JSON.stringify(runtime, null, 2)}\n`);
  return app;
}

function walk(folder, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...walk(path.join(folder, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

// The app archive the Windows program unpacks (reader: packaging/sea/main.cjs).
export function pack(folder, extra = {}) {
  const files = walk(folder).map((name) => [name, fs.readFileSync(path.join(folder, ...name.split('/'))), fs.statSync(path.join(folder, ...name.split('/'))).mode & 0o777]);
  for (const [name, data] of Object.entries(extra)) files.push([name, Buffer.from(data), 0o644]);
  const header = Buffer.from(JSON.stringify({ files: files.map(([name, data, mode]) => [name, data.length, mode]) }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  const raw = Buffer.concat([Buffer.from(PACK_MAGIC, 'latin1'), length, header, ...files.map(([, data]) => data)]);
  const compressed = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
  return { compressed, id: sha256(raw).slice(0, 12), files: files.length, size: raw.length };
}

// A signed node.exe has its signature at the end; it would no longer match.
function stripSignature(exe) {
  const pe = exe.readUInt32LE(0x3c);
  if (exe.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('node.exe is not a PE file');
  const optional = pe + 24;
  const magic = exe.readUInt16LE(optional);
  const directories = optional + (magic === 0x20b ? 112 : 96);
  const security = directories + 4 * 8;
  const offset = exe.readUInt32LE(security);
  const size = exe.readUInt32LE(security + 4);
  if (!offset || !size) return exe;
  exe.writeUInt32LE(0, security);
  exe.writeUInt32LE(0, security + 4);
  return offset + size >= exe.length - 8 ? exe.subarray(0, offset) : exe;
}

// PKG Shelf's icon and name on the program, so Windows (Explorer, the
// firewall prompt, Task Manager) shows PKG Shelf rather than Node.js.
function brand(exe, version) {
  const executable = ResEdit.NtExecutable.from(exe, { ignoreCert: true });
  const resources = ResEdit.NtExecutableResource.from(executable);
  const icons = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(ROOT, 'packaging', 'icons', 'pkg-shelf.ico')));
  for (const group of ResEdit.Resource.IconGroupEntry.fromEntries(resources.entries)) {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons.icons.map((icon) => icon.data));
  }
  const [info] = ResEdit.Resource.VersionInfo.fromEntries(resources.entries);
  const [major, minor, patch] = version.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  for (const language of info.getAllLanguagesForStringValues()) {
    info.setStringValues(language, {
      CompanyName: 'PKG Shelf',
      FileDescription: 'PKG Shelf',
      ProductName: 'PKG Shelf',
      InternalName: 'PKG Shelf',
      OriginalFilename: 'PKG-Shelf.exe',
      LegalCopyright: 'GPL-3.0-or-later. Includes Node.js (MIT).',
      FileVersion: version,
      ProductVersion: version,
    });
    info.setFileVersion(major, minor, patch, 0, language.lang);
    info.setProductVersion(major, minor, patch, 0, language.lang);
  }
  info.outputToResourceEntries(resources.entries);
  // allowShrink: our icons are smaller than Node's. Without it the section
  // keeps its old size on disk while the next one moves up, and they overlap.
  resources.outputResource(executable, false, true);
  return Buffer.from(executable.generate());
}

// The sections of a PE file and its base relocation table, read through them.
function peLayout(exe) {
  const pe = exe.readUInt32LE(0x3c);
  const optional = pe + 24;
  const sizeOfImage = exe.readUInt32LE(optional + 56);
  const directories = optional + 112;
  let table = optional + exe.readUInt16LE(pe + 20);
  const sections = [];
  for (let i = 0; i < exe.readUInt16LE(pe + 6); i++, table += 40) {
    sections.push({ name: exe.toString('latin1', table, table + 8).replace(/\0+$/, ''), size: exe.readUInt32LE(table + 8), address: exe.readUInt32LE(table + 12), raw: exe.readUInt32LE(table + 20) });
  }
  const [address, size] = [exe.readUInt32LE(directories + 40), exe.readUInt32LE(directories + 44)];
  const home = sections.find((section) => address >= section.address && address < section.address + section.size);
  return { sections, sizeOfImage, relocations: home ? exe.subarray(home.raw + address - home.address, home.raw + address - home.address + size) : null };
}

// The program must still be the Node.js it was made from: sections that don't
// overlap, and the same relocations (Windows applies them when it loads the
// program at another address, as it usually does).
function checkProgram(original, output) {
  const before = peLayout(original);
  const after = peLayout(output);
  const sorted = [...after.sections].sort((a, b) => a.address - b.address);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1].address + sorted[i - 1].size > sorted[i].address) throw new Error(`${sorted[i - 1].name} overlaps ${sorted[i].name} in the program`);
  }
  if (!after.relocations || Buffer.compare(before.relocations, after.relocations) !== 0) throw new Error('The program\'s relocations differ from node.exe\'s');
  if (sorted.at(-1).address + sorted.at(-1).size > after.sizeOfImage) throw new Error('The program\'s sections run past its image size');
}

async function buildWindows(app, version) {
  const linux = await nodeRuntime('linux-x64'); // makes the blob: same Node.js version as the program
  const windows = await nodeRuntime('win-x64');
  const work = path.join(WORK, 'sea');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  const archive = pack(app, {
    'start.cjs': '// Starts PKG Shelf from the folder it was unpacked to (see packaging/sea/main.cjs).\nmodule.exports = (url) => import(url);\n',
    'licenses/node.txt': fs.readFileSync(windows.license),
  });
  log(`app: ${archive.files} files, ${(archive.size / 1024).toFixed(0)} KiB -> ${(archive.compressed.length / 1024).toFixed(0)} KiB packed (build ${version}-${archive.id})`);
  fs.copyFileSync(path.join(ROOT, 'packaging', 'sea', 'main.cjs'), path.join(work, 'main.cjs'));
  fs.writeFileSync(path.join(work, 'app.pack'), archive.compressed);
  fs.writeFileSync(path.join(work, 'build.json'), JSON.stringify({ version, id: `${version}-${archive.id}` }));
  fs.writeFileSync(path.join(work, 'sea-config.json'), JSON.stringify({
    main: 'main.cjs',
    output: 'prep.blob',
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false, // the blob is made on Linux for a Windows program
    assets: { 'app.pack': 'app.pack', 'build.json': 'build.json' },
  }));
  run(linux.binary, ['--experimental-sea-config', 'sea-config.json'], { cwd: work });
  const output = path.join(DIST, `PKG-Shelf-${version}-windows-x64.exe`);
  const original = fs.readFileSync(windows.binary);
  fs.writeFileSync(output, brand(stripSignature(Buffer.from(original)), version));
  await postject.inject(output, 'NODE_SEA_BLOB', fs.readFileSync(path.join(work, 'prep.blob')), { sentinelFuse: SEA_FUSE });
  checkProgram(original, fs.readFileSync(output));
  log(`wrote ${path.relative(ROOT, output)} (${(fs.statSync(output).size / 1048576).toFixed(1)} MiB)`);
  return output;
}

async function buildAppImage(app, version) {
  const linux = await nodeRuntime('linux-x64');
  const tool = await download(APPIMAGETOOL, path.join(CACHE, 'appimagetool-x86_64.AppImage'));
  const runtime = await download(APPIMAGE_RUNTIME, path.join(CACHE, 'runtime-x86_64'));
  fs.chmodSync(tool, 0o755);
  const appDir = path.join(WORK, 'PKG_Shelf.AppDir');
  fs.rmSync(appDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(appDir, 'usr', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'usr', 'share', 'licenses', 'node'), { recursive: true });
  fs.copyFileSync(linux.binary, path.join(appDir, 'usr', 'bin', 'node'));
  fs.chmodSync(path.join(appDir, 'usr', 'bin', 'node'), 0o755);
  fs.copyFileSync(linux.license, path.join(appDir, 'usr', 'share', 'licenses', 'node', 'LICENSE'));
  fs.cpSync(app, path.join(appDir, 'usr', 'lib', 'pkg-shelf'), { recursive: true });
  const here = path.join(ROOT, 'packaging', 'appimage');
  fs.copyFileSync(path.join(here, 'AppRun'), path.join(appDir, 'AppRun'));
  fs.chmodSync(path.join(appDir, 'AppRun'), 0o755);
  fs.writeFileSync(path.join(appDir, 'pkg-shelf.desktop'), fs.readFileSync(path.join(here, 'pkg-shelf.desktop'), 'utf8').replace('@VERSION@', version));
  fs.copyFileSync(path.join(ROOT, 'packaging', 'icons', 'pkg-shelf.png'), path.join(appDir, 'pkg-shelf.png'));
  fs.copyFileSync(path.join(ROOT, 'packaging', 'icons', 'pkg-shelf.png'), path.join(appDir, '.DirIcon'));
  const output = path.join(DIST, `PKG-Shelf-${version}-x86_64.AppImage`);
  fs.rmSync(output, { force: true });
  run(tool, ['--no-appstream', '--runtime-file', runtime, appDir, output], {
    env: { ...process.env, ARCH: 'x86_64', APPIMAGE_EXTRACT_AND_RUN: '1', VERSION: version },
  });
  log(`wrote ${path.relative(ROOT, output)} (${(fs.statSync(output).size / 1048576).toFixed(1)} MiB)`);
  return output;
}

async function main(argv) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const targets = argv.flatMap((arg, i) => (arg === '--target' ? [argv[i + 1]] : []));
  const wanted = targets.length ? targets : ['windows', 'appimage'];
  for (const target of wanted) if (!['windows', 'appimage'].includes(target)) throw new Error(`Unknown target: ${target}`);
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('The apps are built on Linux x64.');
  const version = option('--version') || JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) throw new Error(`Not a version: ${version}`);
  if (!argv.includes('--skip-web')) run(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', 'web'], { cwd: ROOT });
  if (!fs.existsSync(path.join(ROOT, 'web', 'dist', 'index.html'))) throw new Error('web/dist is missing: run npm run build');
  fs.mkdirSync(DIST, { recursive: true });
  const app = stage(version);
  const outputs = [];
  if (wanted.includes('windows')) outputs.push(await buildWindows(app, version));
  if (wanted.includes('appimage')) outputs.push(await buildAppImage(app, version));
  const sums = outputs.map((file) => `${sha256(fs.readFileSync(file))}  ${path.basename(file)}`).join('\n');
  fs.writeFileSync(path.join(DIST, 'SHA256SUMS'), `${sums}\n`);
  log(`done: ${outputs.map((file) => path.basename(file)).join(', ')}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[build] ${error.message}`);
    process.exit(1);
  });
}
