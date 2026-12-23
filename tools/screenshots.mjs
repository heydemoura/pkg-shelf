#!/usr/bin/env node
// Drives the real application (server, parser, install queue) against the demo
// library and simulated consoles, and photographs every page and state.
//
//   node tools/screenshots.mjs [--out docs/screenshots] [--format webp|png]
//
// Needs a Chromium: playwright-core's own, CHROME=/path/to/chrome, or one of the
// usual system locations. Nothing here is mocked in the browser: every state on
// screen is produced by the same code paths a real console would exercise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { PROJECT_ROOT } from '../server/config.js';
import { createPkgParser } from '../server/parser/index.js';
import { startDemo } from './demo.mjs';
import { startMockConsole } from './mock-console.mjs';

const MiB = 1024 ** 2;
const args = process.argv.slice(2);
const option = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
const OUT = path.resolve(option('--out', path.join(PROJECT_ROOT, 'docs', 'screenshots')));
const FORMAT = option('--format', 'webp') === 'png' ? 'png' : 'webp';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findChromium() {
  const candidates = [process.env.CHROME, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    for (const entry of fs.readdirSync(cache).sort().reverse()) {
      if (entry.startsWith('chromium_headless_shell-')) candidates.unshift(path.join(cache, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
    }
  } catch {}
  if (process.env.CHROME) candidates.unshift(process.env.CHROME);
  return candidates.find((candidate) => candidate && fs.existsSync(candidate));
}

async function launch() {
  try {
    return await chromium.launch();
  } catch {
    const executablePath = findChromium();
    if (!executablePath) throw new Error('No Chromium found. Set CHROME=/path/to/chrome or run "npx playwright install chromium".');
    process.env.CHROME = executablePath;
    return chromium.launch({ executablePath });
  }
}

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  // A fixed, tidy path: it is visible in the Settings and title screenshots.
  const work = path.join(os.tmpdir(), 'pkg-shelf-demo');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  const browser = await launch();

  // A parser that takes its time, so the scanning state stays on screen long enough.
  const realParser = await createPkgParser();
  const parser = {
    parse: async (file) => { await sleep(230); return realParser.parse(file); },
    readIcon: (file, meta) => realParser.readIcon(file, meta),
    close: () => realParser.close(),
  };

  const demo = await startDemo({ dir: work, port: 0, consoles: false, library: false, speed: 0, parser, mock: { finalizeMs: 7000, cancelCleanupMs: 5000 } });
  const { pro, slim } = demo.mocks;
  const api = async (method, route, body) => {
    const response = await fetch(demo.url + route, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    return response.json();
  };
  const jobs = async () => (await api('GET', '/api/installs')).jobs;
  const until = async (label, check, timeoutMs = 120000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
      await sleep(200);
    }
  };

  // A file that is not a package, to show how unreadable files are reported.
  fs.mkdirSync(path.join(demo.libraryDir, 'PS4'), { recursive: true });
  fs.writeFileSync(path.join(demo.libraryDir, 'PS4', 'interrupted-download.pkg'), 'not a package');

  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark', locale: 'en-US' });
  const page = await desktop.newPage();
  page.on('pageerror', (error) => console.error(`[page error] ${error.message}`));
  // WebP keeps the documentation folder small; the browser does the encoding.
  const converter = await (await browser.newContext()).newPage();
  const toWebp = async (png) => Buffer.from(await converter.evaluate(async (data) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 })).arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }, png.toString('base64')), 'base64');

  const taken = [];
  const shot = async (name, { target = page, full = false } = {}) => {
    await target.waitForTimeout(250);
    const png = await target.screenshot({ fullPage: full });
    fs.writeFileSync(path.join(OUT, `${name}.${FORMAT}`), FORMAT === 'webp' ? await toWebp(png) : png);
    taken.push(name);
    console.log(`  ${name}`);
  };
  const go = async (route, target = page) => {
    await target.goto(demo.url + route, { waitUntil: 'load' });
    await target.evaluate(() => document.fonts.ready);
    await target.waitForTimeout(350);
  };
  const see = (text, target = page, exact = false) => target.getByText(text, { exact }).first().waitFor({ state: 'visible', timeout: 30000 });
  const dialog = () => page.getByRole('dialog');

  // ---- first run -----------------------------------------------------------
  console.log('First run');
  await go('/');
  await see('No library folders');
  await shot('01-library-no-folders');
  await go('/consoles');
  await see('No consoles yet');
  await shot('02-consoles-empty');
  await go('/installs');
  await see('Install queue is empty');
  await shot('03-installs-empty');
  await go('/settings');
  await see('No folders yet');
  await shot('04-settings-empty');
  // A folder with nothing in it yet.
  const emptyFolder = path.join(work, 'new-drive');
  fs.mkdirSync(emptyFolder);
  await api('PUT', '/api/settings', { libraryPaths: [emptyFolder] });
  await until('empty scan', async () => { const data = await api('GET', '/api/library'); return !data.scan.scanning && data.roots.length === 1; });
  await go('/');
  await see('Shelf is empty');
  await shot('04a-library-empty-shelf');
  await api('PUT', '/api/settings', { libraryPaths: [] });
  await go('/settings');
  await see('No folders yet');

  // ---- library folder ------------------------------------------------------
  console.log('Library folder');
  await page.getByLabel('Folder path').fill(demo.libraryDir);
  await page.getByRole('button', { name: 'Browse' }).click();
  await see('Use this folder');
  await dialog().getByText('PS5', { exact: true }).waitFor();
  await shot('05-settings-folder-browser');
  await page.getByRole('button', { name: 'Use this folder' }).click();
  await see('Reading packages');
  await shot('06-settings-scanning');
  await go('/');
  await see('Reading packages');
  await page.waitForTimeout(900);
  await shot('07-library-scanning');
  await until('scan to finish', async () => { const library = await api('GET', '/api/library'); return !library.scan.scanning && library.packages.length >= 27; });
  await go('/');
  await see('Register a PS5');
  await shot('08-library-no-console');

  // ---- consoles ------------------------------------------------------------
  console.log('Consoles');
  await go('/consoles');
  await page.getByRole('button', { name: 'Add console' }).first().click();
  await dialog().waitFor();
  await shot('09-console-add');
  await dialog().getByPlaceholder('192.168.0.50').fill('300.1.1.1');
  await dialog().getByRole('button', { name: 'Add console' }).click();
  await see('is not a valid IP address');
  await shot('10-console-add-invalid');
  await dialog().getByPlaceholder('PS5 · Living Room').fill(demo.presets.pro.name);
  await dialog().getByPlaceholder('192.168.0.50').fill(pro.host);
  if (pro.port !== 8844) await dialog().getByRole('textbox', { name: 'Port', exact: true }).fill(String(pro.port));
  await dialog().getByRole('button', { name: 'Test connection' }).click();
  await see('answered');
  await shot('11-console-add-test-ok');
  await dialog().getByRole('button', { name: 'Add console' }).click();
  await see(`${demo.presets.pro.name} added`);
  await shot('12-console-added');

  const addConsole = async (name, host, port, { test = false } = {}) => {
    await page.getByRole('button', { name: /^Add/ }).first().click();
    await dialog().waitFor();
    await dialog().getByPlaceholder('PS5 · Living Room').fill(name);
    await dialog().getByPlaceholder('192.168.0.50').fill(host);
    if (port !== 8844) await dialog().getByRole('textbox', { name: 'Port', exact: true }).fill(String(port));
    if (test) await dialog().getByRole('button', { name: 'Test connection' }).click();
  };
  await addConsole(demo.presets.slim.name, slim.host, slim.port);
  await dialog().getByRole('button', { name: 'Add console' }).click();
  await dialog().waitFor({ state: 'detached' });
  await addConsole(demo.presets.office.name, demo.presets.office.host, 8844, { test: true });
  await see('No answer from');
  await shot('13-console-add-test-failed');
  await dialog().getByRole('button', { name: 'Add console' }).click();
  await dialog().waitFor({ state: 'detached' });
  await until('console statuses', async () => {
    const list = await api('GET', '/api/consoles');
    return list.length === 3 && list.filter((entry) => entry.status.online).length === 2 && list.some((entry) => entry.status.state === 'offline');
  });
  await page.waitForTimeout(4500); // let the toasts leave
  await shot('14-consoles');
  await page.locator('button[title="Target console for installs"]:visible').first().click();
  await see('Install target');
  await shot('15-console-picker');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: `Edit ${demo.presets.slim.name}` }).click();
  await dialog().waitFor();
  await shot('16-console-edit');
  await dialog().getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: `Remove ${demo.presets.office.name}` }).click();
  await dialog().waitFor();
  await shot('17-console-remove');
  await dialog().getByRole('button', { name: 'Keep' }).click();

  const consoles = await api('GET', '/api/consoles');
  const consoleId = (name) => consoles.find((entry) => entry.name === name).id;
  const proId = consoleId(demo.presets.pro.name);
  const slimId = consoleId(demo.presets.slim.name);
  const setTarget = async (name) => {
    await page.locator('button[title="Target console for installs"]:visible').first().click();
    await page.getByRole('option', { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).click();
  };
  const library = await api('GET', '/api/library');
  const pkg = (titleId, kind, title) => library.packages.find((entry) => entry.title_id === titleId && entry.pkg_type === kind && (!title || entry.title_name === title));
  await until('eligibility', async () => { const data = await api('GET', `/api/consoles/${proId}/eligibility`); return !data.refreshing && Object.keys(data.items).length >= 27; });

  // ---- library -------------------------------------------------------------
  console.log('Library');
  await go('/');
  await see('INSTALLED', page, true);
  await shot('18-library');
  await shot('19-library-full', { full: true });
  await page.getByLabel('Search titles').fill('crown');
  await shot('20-library-search');
  await page.getByLabel('Search titles').fill('');
  await page.getByRole('button', { name: 'PS4', exact: true }).click();
  await shot('21-library-ps4');
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await page.getByLabel('Filter by install state').selectOption('new');
  await shot('22-library-new-content');
  await page.getByLabel('Filter by install state').selectOption('all');
  await page.getByLabel('Search titles').fill('zelda');
  await see('No matching titles');
  await shot('23-library-no-matches');
  await page.getByLabel('Search titles').fill('');
  await setTarget(demo.presets.office.name);
  await see('is offline');
  await shot('24-library-target-offline');
  await go('/title/PPSA10003');
  await see('is offline');
  await shot('25-title-target-offline');
  await setTarget(demo.presets.pro.name);

  // ---- titles --------------------------------------------------------------
  console.log('Titles');
  await go('/title/PPSA10003');
  await see('Install Base + Update');
  await shot('26-title-not-installed');
  await shot('27-title-not-installed-full', { full: true });
  await go('/title/PPSA10001');
  await see('Base Installed');
  await shot('28-title-installed-new-content');
  await go('/title/PPSA10002');
  await see('everything installed');
  await shot('29-title-everything-installed');
  await go('/title/PPSA10007');
  await see('No Base Package in Library');
  await shot('30-title-no-base');
  await go('/title/CUSA20001');
  await see('Base Installed');
  await shot('31-title-ps4-full', { full: true });
  await go('/title/PPSA10006');
  await page.getByText('Metadata', { exact: true }).scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, 220));
  await shot('32-title-metadata-localized');
  await go('/title/NOPE00000');
  await see('Title not found');
  await shot('33-title-not-found');

  // ---- installs ------------------------------------------------------------
  console.log('Installs');
  // The simulated installer can jump ahead (mock-only), so a 25 GB install does
  // not have to be streamed in full just to photograph the middle of it.
  pro.setSpeed(62 * MiB);
  await go('/title/PPSA10005');
  await page.getByRole('button', { name: /Install Base \+ Update/ }).click();
  await see('added to install queue');
  await shot('34-title-queued');
  await api('POST', '/api/installs', { consoleId: proId, packageIds: [pkg('PPSA10006', 'base').id] });
  await until('first install to start', async () => (await jobs()).some((job) => job.state === 'installing' && job.progress > 0));
  pro.skipTo(36);
  await until('first install to pass a third', async () => (await jobs()).some((job) => job.state === 'installing' && job.progress >= 36));
  await sleep(9500); // a full window for the speed meter
  await go('/installs');
  await see('Installing to PS5');
  await shot('35-installs-active');
  await go('/');
  await see('INSTALLING', page, true);
  await shot('36-library-installing');

  // A second console: first busy with someone else's install, then with ours.
  const foreignOwner = 'f'.repeat(64);
  const foreign = await (await fetch(`${slim.url}/api/queue`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobs: [{ owner: foreignOwner, file_key: 'usb-install', title_id: 'PPSA10042', title_name: 'Astro Courier', content_id: '', kind: 'base', version: 'v1.00', total_bytes: 31 * 1024 ** 3 }] }),
  })).json();
  const heartbeat = setInterval(() => fetch(`${slim.url}/api/queue/heartbeat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ owner: foreignOwner }) }).catch(() => {}), 3000);
  slim.setSpeed(38 * MiB);
  await api('POST', '/api/installs', { consoleId: slimId, packageIds: [pkg('CUSA20003', 'base').id] });
  await until('second console to wait', async () => (await jobs()).some((job) => job.consoleId === slimId && job.state === 'waiting' && job.queue_ahead > 0));
  await go('/installs');
  await see('Waiting for console');
  await shot('37-installs-two-consoles-waiting');
  await api('POST', `/api/consoles/${slimId}/refresh`);
  await go('/consoles');
  await see('Busy outside PKG Shelf');
  await shot('38-consoles-busy');
  clearInterval(heartbeat);
  await fetch(`${slim.url}/api/queue/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: foreign.ids[0] }) });
  await until('second console to install', async () => (await jobs()).some((job) => job.consoleId === slimId && job.state === 'installing' && job.progress > 0));
  slim.skipTo(58);
  await until('second console to pass half', async () => (await jobs()).some((job) => job.consoleId === slimId && job.state === 'installing' && job.progress >= 58));
  await sleep(9000);
  await go('/installs');
  await shot('39-installs-two-consoles');

  // ---- phone ---------------------------------------------------------------
  console.log('Phone');
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: 'dark', locale: 'en-US' });
  const mobile = await phone.newPage();
  await go('/installs', mobile);
  await see('Installing to PS5', mobile);
  await shot('m1-installs', { target: mobile });
  await go('/', mobile);
  await see('INSTALLED', mobile, true);
  await shot('m2-library', { target: mobile });
  await go('/title/PPSA10001', mobile);
  await see('Base Installed', mobile);
  await shot('m3-title', { target: mobile });
  await mobile.getByText('Metadata', { exact: true }).scrollIntoViewIfNeeded();
  await mobile.evaluate(() => window.scrollBy(0, 420));
  await shot('m4-title-metadata', { target: mobile });
  await go('/consoles', mobile);
  await see('Online', mobile);
  await shot('m5-consoles', { target: mobile });
  await mobile.getByRole('button', { name: /^Add/ }).first().click();
  await mobile.getByRole('dialog').waitFor();
  await shot('m6-console-add', { target: mobile });
  await go('/settings', mobile);
  await shot('m7-settings', { target: mobile });
  await mobile.getByRole('button', { name: /^Menu/ }).click();
  await shot('m8-menu', { target: mobile });
  await phone.close();

  // ---- finishing, success, failure, cancel ----------------------------------
  console.log('Outcomes');
  slim.skipTo(99);
  slim.setSpeed(0);
  await until('second console to finish', async () => (await jobs()).some((job) => job.consoleId === slimId && job.state === 'completed'), 120000);
  await go('/installs');
  await page.waitForTimeout(4500); // let the toast of the second console leave
  pro.skipTo(99.6);
  pro.setSpeed(0);
  await until('finalization', async () => (await jobs()).some((job) => job.consoleId === proId && job.state === 'installing' && /Finishing/.test(job.prompt)), 120000);
  await page.waitForTimeout(600);
  await shot('40-installs-finishing');
  await see('installed on');
  await shot('41-install-completed');
  // The update that follows the base is made to fail the way a console reports it.
  pro.failNext('Installation timed out during finalization');
  pro.skipTo(99);
  await until('update to fail', async () => (await jobs()).some((job) => job.title_id === 'PPSA10005' && job.kind === 'update' && job.state === 'failed'), 120000);
  await see('timed out during finalization');
  await shot('42-install-failed');
  // Next in line is running now: cancel it from the page.
  pro.setSpeed(45 * MiB);
  await until('third install to run', async () => (await jobs()).some((job) => job.title_id === 'PPSA10006' && job.state === 'installing' && job.progress > 0), 120000);
  pro.skipTo(12);
  await until('third install to move', async () => (await jobs()).some((job) => job.title_id === 'PPSA10006' && job.progress >= 12), 60000);
  await go('/installs');
  await page.getByRole('button', { name: 'Cancel install' }).first().click();
  await see('Canceling installation');
  await shot('43-install-canceling');
  await until('everything to settle', async () => (await jobs()).every((job) => ['completed', 'failed', 'canceled'].includes(job.state)), 180000);
  await go('/installs');
  await see('History');
  await shot('44-installs-history');
  await page.getByRole('button', { name: /^Failed/ }).click();
  await shot('45-installs-history-failed');

  // ---- settings, with a folder that went missing ----------------------------
  console.log('Settings');
  const gone = path.join(work, 'usb-archive');
  fs.mkdirSync(gone);
  const settings = await api('GET', '/api/settings');
  await api('PUT', '/api/settings', { libraryPaths: [...settings.libraryPaths, gone] });
  await until('scan', async () => !(await api('GET', '/api/library')).scan.scanning);
  fs.rmSync(gone, { recursive: true, force: true });
  await api('POST', '/api/library/scan', {});
  await until('rescan', async () => { const data = await api('GET', '/api/library'); return !data.scan.scanning && data.roots.some((root) => root.exists === false); });
  await go('/settings');
  await page.getByText('could not be read').click();
  await shot('46-settings');
  await shot('47-settings-full', { full: true });

  // ---- a console still on PKG Manager 1.4 -------------------------------------
  console.log('Outdated console');
  const old = await startMockConsole({ name: 'PS5 · Den', version: '1.4.1', host: '127.0.0.1', port: 0, wsPort: 0, log: false });
  await go('/consoles');
  await addConsole('PS5 · Den', old.host, old.port, { test: true });
  await see('too old for PKG Shelf');
  await shot('48-console-add-test-outdated');
  await dialog().getByRole('button', { name: 'Add console' }).click();
  await dialog().waitFor({ state: 'detached' });
  await until('outdated console status', async () => (await api('GET', '/api/consoles')).some((entry) => entry.name === 'PS5 · Den' && entry.status.online));
  await page.waitForTimeout(4500); // let the toast leave
  await shot('49-consoles-outdated', { full: true });
  await setTarget('PS5 · Den');
  await go('/title/PPSA10003');
  await see('Update PKG Manager');
  await shot('50-title-target-outdated');

  // ---- connection lost -------------------------------------------------------
  // The server goes away while a page is open.
  await go('/installs');
  await demo.app.close();
  await see('Connection to PKG Shelf lost');
  await shot('51-connection-lost');

  await browser.close();
  await Promise.all([pro.close(), slim.close(), old.close()]);
  fs.rmSync(work, { recursive: true, force: true });
  console.log(`${taken.length} screenshots in ${OUT}`);
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
