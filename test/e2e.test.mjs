// End to end: fixture packages on disk -> PKG Shelf (real parser, real queue,
// real uploader) -> a mock console that behaves like PKG Manager and hashes
// every byte its simulated installer reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.js';
import { startMockConsole } from '../tools/mock-console.mjs';
import { buildPkg } from '../tools/make-fixtures.mjs';

const MiB = 1024 * 1024;
const FINISHED = new Set(['completed', 'failed', 'canceled']);

const PACKAGES = {
  base: { titleId: 'PPSA90001', title: 'Test Drive', kind: 'base', version: '01.000.000', size: 7 * MiB + 4321, sdk: 0x09000001 },
  update: { titleId: 'PPSA90001', title: 'Test Drive', kind: 'update', version: '01.020.000', size: 3 * MiB + 99 },
  dlc: { titleId: 'PPSA90001', title: 'Test Drive: Extra Track', gameTitle: 'Test Drive', kind: 'dlc', size: 2 * MiB + 7 },
  ps4: { titleId: 'CUSA90002', title: 'Old Favourite', kind: 'base', version: '01.03', size: 4 * MiB + 1 },
};

async function until(label, check, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(40);
  }
}

async function startStack(t, { mock = {}, packages = PACKAGES, registerConsole = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-e2e-'));
  const library = path.join(dir, 'library');
  const built = {};
  for (const [key, options] of Object.entries(packages)) {
    built[key] = await buildPkg({ path: path.join(library, `${key}.pkg`), fill: 'random', seed: key, ...options });
  }
  const console_ = await startMockConsole({ port: 0, wsPort: 0, verify: true, speed: 0, finalizeMs: 40, log: false, ...mock });
  const config = { host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data'), webDir: path.join(dir, 'no-web'), initialLibraryPaths: [library], version: 'test' };
  const stack = { dir, library, built, console: console_, config, app: null, base: '', consoleId: '' };

  stack.boot = async () => {
    // Uninstalls are confirmed by polling the console; quickly in tests.
    stack.app = await createApp(config, { uninstall: { pollMs: 40, waitMs: 4000 } });
    const address = await stack.app.listen();
    stack.base = `http://127.0.0.1:${address.port}`;
  };
  stack.api = async (method, route, body, headers = {}) => {
    const response = await fetch(stack.base + route, {
      method,
      headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, body: payload };
  };
  stack.get = async (route) => (await stack.api('GET', route)).body;
  stack.scanned = (count) => until('library scan', async () => {
    const data = await stack.get('/api/library');
    return !data.scan.scanning && data.packages.length === count ? data : null;
  });
  stack.pkg = (data, key) => data.packages.find((entry) => entry.path === built[key].path);
  stack.jobs = async () => (await stack.get('/api/installs')).jobs;
  stack.settled = (count, timeoutMs = 30000) => until('installs to finish', async () => {
    const jobs = await stack.jobs();
    return jobs.length >= count && jobs.every((job) => FINISHED.has(job.state)) ? jobs : null;
  }, timeoutMs);
  stack.register = async () => {
    const created = await stack.api('POST', '/api/consoles', { name: 'Mock PS5', host: console_.host, port: console_.port, loaderPort: console_.loaderPort });
    assert.equal(created.status, 200);
    stack.consoleId = created.body.id;
    await until('console online', async () => (await stack.get('/api/consoles'))[0].status.online);
    return stack.consoleId;
  };
  stack.eligibility = (count) => until('eligibility', async () => {
    const data = await stack.get(`/api/consoles/${stack.consoleId}/eligibility`);
    return !data.refreshing && Object.keys(data.items).length === count ? data.items : null;
  });

  t.after(async () => {
    await stack.app?.close().catch(() => {});
    await console_.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await stack.boot();
  stack.data = await stack.scanned(Object.keys(packages).length);
  if (registerConsole) await stack.register();
  return stack;
}

test('the library shows what PKG Manager\'s parser reads from each package', async (t) => {
  const stack = await startStack(t, { registerConsole: false });
  for (const [key, fixture] of Object.entries(stack.built)) {
    const pkg = stack.pkg(stack.data, key);
    assert.ok(pkg, `${key} is listed`);
    assert.equal(pkg.title_id, fixture.expected.title_id);
    assert.equal(pkg.title_name, fixture.expected.title_name);
    assert.equal(pkg.content_id, fixture.expected.content_id);
    assert.equal(pkg.app_version, fixture.expected.app_version);
    assert.equal(pkg.pkg_type, fixture.expected.pkg_type);
    assert.equal(pkg.file_size, fixture.size);
  }
  const base = stack.pkg(stack.data, 'base');
  assert.equal(base.platform, 'PS5');
  assert.equal(base.sdk_target, '9.xx');
  assert.equal(stack.pkg(stack.data, 'ps4').platform, 'PS4');
  assert.equal(stack.pkg(stack.data, 'dlc').pkg_type, 'dlc');

  const icon = await fetch(`${stack.base}/api/icons/${base.icon}.png`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.match(icon.headers.get('cache-control'), /immutable/);
  const bytes = Buffer.from(await icon.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal((await fetch(`${stack.base}/api/icons/${'0'.repeat(32)}.png`)).status, 404);
  assert.equal((await fetch(`${stack.base}/api/icons/..%2F..%2Fsettings.json`)).status, 404);
});

test('base, update and DLC install in dependency order, byte for byte', async (t) => {
  const stack = await startStack(t);
  const before = await stack.eligibility(4);
  const id = (key) => stack.pkg(stack.data, key).id;
  assert.equal(before[id('base')].can_install, true);
  assert.equal(before[id('update')].install_disabled_reason, 'Base package is not installed');
  assert.equal(before[id('dlc')].install_disabled_reason, 'Base package is not installed');

  // Follow the event stream while the installs run.
  const events = new Set();
  const stream = await fetch(`${stack.base}/api/events`);
  const reader = stream.body.getReader();
  (async () => {
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true }));
      if (done) return;
      for (const match of decoder.decode(value).matchAll(/^event: (\w+)$/gm)) events.add(match[1]);
    }
  })();

  // Asked for in the wrong order on purpose.
  const queued = await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: [id('dlc'), id('update'), id('base')] });
  assert.equal(queued.status, 200);
  assert.equal(queued.body.jobs[0].kind, 'base', 'the base goes first');
  assert.equal(queued.body.jobs.length, 3);

  const jobs = await stack.settled(3);
  await reader.cancel();
  assert.deepEqual(jobs.map((job) => [job.kind, job.state, job.error]).sort(), [['base', 'completed', ''], ['dlc', 'completed', ''], ['update', 'completed', '']]);
  for (const job of jobs) {
    assert.equal(job.progress, 100);
    assert.equal(job.sent_bytes, job.total_bytes);
    assert.equal(job.owner, undefined, 'owner tokens never leave the server');
  }

  const delivered = stack.console.state.installs;
  assert.deepEqual(delivered.map((entry) => entry.kind), queued.body.jobs.map((job) => job.kind), 'console installed them in queue order');
  for (const key of ['base', 'update', 'dlc']) {
    const entry = delivered.find((item) => item.kind === key);
    assert.equal(entry.bytesRead, stack.built[key].size);
    assert.equal(entry.sha256, stack.built[key].sha256, `${key} arrived intact`);
  }
  assert.equal(stack.console.state.stats.uploader_disconnects, 0);
  assert.ok(events.has('installs') && events.has('progress'), `events seen: ${[...events]}`);

  const after = await until('fresh eligibility', async () => {
    const items = await stack.eligibility(4);
    return items[id('base')].is_installed ? items : null;
  });
  assert.equal(after[id('base')].install_disabled_reason, 'Installed version is same or newer');
  assert.equal(after[id('update')].install_disabled_reason, 'Installed version is same or newer');
  assert.equal(after[id('dlc')].install_disabled_reason, 'DLC is already installed');
  assert.equal(after[id('ps4')].can_install, true);

  // Asking again is refused by the console's own rules, not by a stale cache.
  await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: [id('base')] });
  const again = (await stack.settled(4)).find((job) => job.kind === 'base' && job.state === 'failed');
  assert.equal(again.error, 'Installed version is same or newer');
});

test('a small RAM window on the console still gets every byte', async (t) => {
  const stack = await startStack(t, { mock: { slots: 4 }, packages: { big: { titleId: 'PPSA90009', title: 'Window Test', size: 21 * MiB + 513 } } });
  const pkg = stack.pkg(stack.data, 'big');
  await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: [pkg.id] });
  const [job] = await stack.settled(1);
  assert.equal(job.state, 'completed', job.error);
  assert.equal(stack.console.state.installs[0].sha256, stack.built.big.sha256);
  assert.ok(stack.console.state.stats.evictions > 0, 'the window was too small to hold the package');
});

test('canceling a running install frees the console for the next one', async (t) => {
  const stack = await startStack(t, { mock: { speed: 1.5 * MiB } });
  const id = (key) => stack.pkg(stack.data, key).id;
  await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: [id('base'), id('ps4')] });
  const running = await until('first install to move', async () => (await stack.jobs()).find((job) => job.kind === 'base' && job.state === 'installing' && job.progress > 0));
  assert.equal((await stack.jobs()).find((job) => job.title_id === 'CUSA90002').queue_position, 1);

  assert.equal((await stack.api('POST', `/api/installs/${running.id}/cancel`, {})).status, 200);
  stack.console.setSpeed(0);
  const jobs = await stack.settled(2);
  const canceled = jobs.find((job) => job.id === running.id);
  assert.equal(canceled.state, 'canceled');
  assert.equal(jobs.find((job) => job.title_id === 'CUSA90002').state, 'completed');
  assert.equal(stack.console.state.queue.find((job) => job.id === canceled.console_job_id).state, 'canceled');
  assert.deepEqual(Object.keys(stack.console.state.installed), ['CUSA90002']);

  assert.equal((await stack.api('POST', `/api/installs/${running.id}/cancel`, {})).status, 409);
  assert.equal((await stack.api('DELETE', `/api/installs/${running.id}`)).status, 200);
  assert.equal((await stack.jobs()).length, 1);
});

test('a failure reported by the console is shown, and retry runs the install again', async (t) => {
  const stack = await startStack(t);
  const pkg = stack.pkg(stack.data, 'ps4');
  stack.console.failNext('Installation timed out during finalization');
  await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: [pkg.id] });
  const [failed] = await stack.settled(1);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error, 'Installation timed out during finalization');

  assert.equal((await stack.api('POST', `/api/installs/${failed.id}/retry`, {})).status, 200);
  const retried = await until('retry to finish', async () => (await stack.jobs()).find((job) => job.id === failed.id && job.state === 'completed'));
  assert.equal(retried.attempt, 2);
  assert.equal(retried.error, '');
  assert.equal(stack.console.state.installs.at(-1).sha256, stack.built.ps4.sha256);
  assert.equal((await stack.api('POST', `/api/installs/${failed.id}/retry`, {})).status, 409);
});

test('an update without its base fails with the console\'s own reason', async (t) => {
  const stack = await startStack(t);
  await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: [stack.pkg(stack.data, 'update').id] });
  const [job] = await stack.settled(1);
  assert.equal(job.state, 'failed');
  assert.equal(job.error, 'Base package is not installed');
  assert.equal(stack.console.state.queue.length, 0, 'nothing was queued on the console');
});

test('an unreachable console is reported as such', async (t) => {
  const stack = await startStack(t, { registerConsole: false });
  // A port that is closed for certain.
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));

  const probe = await stack.api('POST', '/api/consoles/probe', { host: '127.0.0.1', port });
  assert.equal(probe.body.online, false);
  assert.match(probe.body.error, /Connection refused/);
  const created = await stack.api('POST', '/api/consoles', { name: 'Sleeping', host: '127.0.0.1', port });
  await until('offline status', async () => (await stack.get('/api/consoles'))[0].status.state === 'offline');
  await stack.api('POST', '/api/installs', { consoleId: created.body.id, packageIds: [stack.pkg(stack.data, 'ps4').id] });
  const [job] = await stack.settled(1);
  assert.equal(job.state, 'failed');
  assert.match(job.error, /Connection refused/);

  // Removing a console cancels what was queued for it.
  const again = await stack.api('POST', `/api/installs/${job.id}/retry`, {});
  assert.equal(again.status, 200);
  await stack.api('DELETE', `/api/consoles/${created.body.id}`);
  assert.equal((await stack.api('POST', `/api/installs/${job.id}/retry`, {})).status, 409);
});

test('a restart marks the interrupted install and resumes the queue', async (t) => {
  const stack = await startStack(t, { mock: { speed: 0.5 * MiB } });
  const id = (key) => stack.pkg(stack.data, key).id;
  await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: [id('base'), id('ps4')] });
  await until('first install to move', async () => (await stack.jobs()).some((job) => job.state === 'installing' && job.sent_bytes > 0));
  await stack.app.close();

  stack.console.setSpeed(0);
  await stack.boot();
  await stack.scanned(4);
  const jobs = await stack.settled(2);
  const interrupted = jobs.find((job) => job.kind === 'base' && job.title_id === 'PPSA90001');
  assert.equal(interrupted.state, 'failed');
  assert.match(interrupted.error, /^Interrupted/);
  assert.equal(jobs.find((job) => job.title_id === 'CUSA90002').state, 'completed', 'the queued install ran after the restart');
  assert.deepEqual(Object.keys(stack.console.state.installed), ['CUSA90002']);
  assert.equal((await stack.get('/api/consoles')).length, 1, 'consoles survive a restart');
});

test('the catalogue follows the folder: new, removed and unreadable files', async (t) => {
  const stack = await startStack(t, { registerConsole: false });
  const extra = await buildPkg({ path: path.join(stack.library, 'nested', 'deeper', 'extra.pkg'), titleId: 'CUSA90003', title: 'Late Arrival', size: 2 * MiB, fill: 'random' });
  fs.writeFileSync(path.join(stack.library, 'broken.pkg'), crypto.randomBytes(4096));
  fs.writeFileSync(path.join(stack.library, 'notes.txt'), 'not a package');
  fs.writeFileSync(path.join(stack.library, '.hidden.pkg'), 'ignored');
  await stack.api('POST', '/api/library/scan', {});
  let data = await stack.scanned(5);
  assert.equal(data.packages.find((entry) => entry.path === extra.path).title_name, 'Late Arrival');
  assert.deepEqual(data.problems.map((problem) => path.basename(problem.path)), ['broken.pkg']);
  assert.equal(data.roots[0].packages, 5);

  fs.rmSync(stack.built.ps4.path);
  fs.rmSync(path.join(stack.library, 'broken.pkg'));
  await stack.api('POST', '/api/library/scan', {});
  data = await stack.scanned(4);
  assert.equal(stack.pkg(data, 'ps4'), undefined);
  assert.deepEqual(data.problems, []);

  // Removing the folder from the settings empties the shelf.
  assert.equal((await stack.api('PUT', '/api/settings', { libraryPaths: [] })).status, 200);
  await stack.scanned(0);
  assert.equal((await stack.api('PUT', '/api/settings', { libraryPaths: ['relative/path'] })).status, 400);
  assert.equal((await stack.api('PUT', '/api/settings', { libraryPaths: [path.join(stack.dir, 'missing')] })).status, 400);
  assert.equal((await stack.api('PUT', '/api/settings', { scanIntervalMinutes: 7 })).status, 400);

  // Automatic trophy sync: on by default, listed intervals only, and changing
  // it starts no library scan.
  assert.equal((await stack.get('/api/settings')).trophySyncMinutes, 15);
  assert.deepEqual((await stack.get('/api/meta')).trophySyncIntervals, [0, 5, 15, 30, 60]);
  assert.equal((await stack.api('PUT', '/api/settings', { trophySyncMinutes: 7 })).status, 400);
  const lastScan = (await stack.get('/api/library')).scan.finishedAt;
  const saved = await stack.api('PUT', '/api/settings', { trophySyncMinutes: 0 });
  assert.deepEqual([saved.status, saved.body.trophySyncMinutes], [200, 0]);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal((await stack.get('/api/library')).scan.finishedAt, lastScan);
});

// ---- uninstalling ------------------------------------------------------------
async function uninstalled(stack, titleId) {
  return until('the uninstall to finish', async () => {
    const job = (await stack.get('/api/uninstalls')).find((entry) => entry.title_id === titleId);
    return job && job.state !== 'running' ? job : null;
  });
}

test('uninstalling a game removes it with its update and DLC, then the badges update', async (t) => {
  const stack = await startStack(t);
  stack.console.state.installed.PPSA90001 = '01.020.000';
  stack.console.state.installedDlc.push(stack.built.dlc.contentId);
  await stack.api('POST', `/api/consoles/${stack.consoleId}/eligibility/refresh`, {});
  let items = await stack.eligibility(4);
  const base = stack.pkg(stack.data, 'base');
  await until('the base to show as installed', async () => {
    items = (await stack.get(`/api/consoles/${stack.consoleId}/eligibility`)).items;
    return items[base.id]?.is_installed;
  });

  const started = await stack.api('POST', `/api/consoles/${stack.consoleId}/uninstall`, { titleId: 'PPSA90001' });
  assert.equal(started.status, 200);
  assert.deepEqual([started.body.state, started.body.title_name, started.body.console_name], ['running', 'Test Drive', 'Mock PS5']);
  const job = await uninstalled(stack, 'PPSA90001');
  assert.equal(job.state, 'completed', job.error);
  assert.deepEqual(job.codes, { app: 0, patch: 0, addcont: 0x80a30003 });
  assert.deepEqual(stack.console.payloads.map((entry) => entry.title), ['PPSA90001']);
  assert.equal(stack.console.state.installed.PPSA90001, undefined);
  assert.deepEqual(stack.console.state.installedDlc, []);
  await until('the badges to update', async () => {
    const data = await stack.get(`/api/consoles/${stack.consoleId}/eligibility`);
    return !data.refreshing && data.items[base.id]?.is_installed === false ? data : null;
  });
});

test('uninstalling refuses what it cannot do safely and reports what the console says', async (t) => {
  const stack = await startStack(t, { mock: { uninstallMs: 400 } });
  const uninstall = (titleId) => stack.api('POST', `/api/consoles/${stack.consoleId}/uninstall`, { titleId });
  stack.console.state.installed.PPSA90001 = '01.000.000';
  stack.console.state.installed.CUSA90002 = '01.03';

  assert.equal((await uninstall('nope')).status, 400);
  assert.match((await uninstall('PPSA12345')).body.error, /base package on the shelf/);
  assert.equal((await stack.api('POST', '/api/consoles/missing/uninstall', { titleId: 'PPSA90001' })).status, 404);

  // The console refuses: the game stays.
  stack.console.setUninstall({ code: 0x80a30005 });
  await uninstall('PPSA90001');
  let job = await uninstalled(stack, 'PPSA90001');
  assert.deepEqual([job.state, job.error], ['failed', 'The console refused to uninstall the game (0x80A30005)']);
  assert.equal(stack.console.state.installed.PPSA90001, '01.000.000', 'still installed');

  // Accepted, but the game never goes away: reported once the wait runs out.
  stack.console.setUninstall({ code: 0, removes: false });
  await uninstall('PPSA90001');
  await until('a second attempt', async () => (await stack.get('/api/uninstalls')).length === 2);
  job = (await until('the second attempt to finish', async () => {
    const [latest] = await stack.get('/api/uninstalls');
    return latest.state !== 'running' ? latest : null;
  }));
  assert.equal(job.state, 'failed');
  assert.match(job.error, /still shows as installed/);

  // Installs queued meanwhile wait for the uninstall; a running uninstall blocks a second one.
  stack.console.setUninstall({ code: 0, removes: true });
  const ps4 = stack.pkg(stack.data, 'ps4');
  assert.equal((await uninstall('CUSA90002')).status, 200);
  assert.equal((await uninstall('PPSA90001')).status, 409);
  const queued = await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: [ps4.id] });
  assert.equal(queued.body.jobs.length, 1);
  assert.equal((await stack.jobs())[0].state, 'queued');
  job = await uninstalled(stack, 'CUSA90002');
  assert.equal(job.state, 'completed', job.error);
  const [install] = await stack.settled(1);
  assert.equal(install.state, 'completed', install.error);
  assert.ok(install.started_at >= job.finished_at, 'the install started after the uninstall');

  // And an install in progress blocks uninstalling (the update; the base is already installed).
  stack.console.pauseAt(50);
  const update = stack.pkg(stack.data, 'update');
  await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: [update.id] });
  await until('the install to run', async () => (await stack.jobs()).some((entry) => entry.package_id === update.id && entry.state === 'installing'));
  assert.match((await uninstall('PPSA90001')).body.error, /installs queued or running/);
  stack.console.resume();
});

test('a package downloads through the browser: whole, resumed by range, under its own name', async (t) => {
  const stack = await startStack(t, { registerConsole: false });
  const pkg = stack.pkg(stack.data, 'base');
  const size = stack.built.base.size;
  const url = `${stack.base}/api/packages/${pkg.id}/download`;
  const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

  const whole = await fetch(url);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('content-type'), 'application/octet-stream');
  assert.equal(whole.headers.get('content-disposition'), `attachment; filename="base.pkg"; filename*=UTF-8''base.pkg`);
  assert.equal(whole.headers.get('accept-ranges'), 'bytes');
  assert.equal(Number(whole.headers.get('content-length')), size);
  const body = Buffer.from(await whole.arrayBuffer());
  assert.equal(sha256(body), stack.built.base.sha256, 'the bytes of the file on disk');

  const part = await fetch(url, { headers: { Range: 'bytes=1048570-1048585' } }); // across a 1 MiB read
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 1048570-1048585/${size}`);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), body.subarray(1048570, 1048586));
  const rest = await fetch(url, { headers: { Range: `bytes=${size - 5000}-` } });
  assert.deepEqual([rest.status, Buffer.from(await rest.arrayBuffer())], [206, body.subarray(size - 5000)]);
  const tail = await fetch(url, { headers: { Range: 'bytes=-10' } });
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), body.subarray(size - 10));
  const past = await fetch(url, { headers: { Range: `bytes=${size}-` } });
  assert.deepEqual([past.status, past.headers.get('content-range')], [416, `bytes */${size}`]);

  // If-Range: resume only if the file is the one the download started with.
  const etag = whole.headers.get('etag');
  const same = await fetch(url, { headers: { Range: 'bytes=0-9', 'If-Range': etag } });
  assert.deepEqual([same.status, Number(same.headers.get('content-length'))], [206, 10]);
  const changed = await fetch(url, { headers: { Range: 'bytes=0-9', 'If-Range': '"something-else"' } });
  assert.deepEqual([changed.status, Number(changed.headers.get('content-length'))], [200, size]);
  await changed.body.cancel();

  const head = await fetch(url, { method: 'HEAD' });
  assert.deepEqual([head.status, Number(head.headers.get('content-length')), (await head.arrayBuffer()).byteLength], [200, size, 0]);

  assert.deepEqual(await stack.api('GET', '/api/packages/nope/download'), { status: 404, body: { error: 'Package not found' } });
  fs.rmSync(stack.built.update.path);
  const gone = await stack.api('GET', `/api/packages/${stack.pkg(stack.data, 'update').id}/download`);
  assert.deepEqual(gone, { status: 404, body: { error: 'The package file is no longer on the disk' } });
});

test('the API refuses bad input and requests from other origins', async (t) => {
  const stack = await startStack(t);
  const id = stack.pkg(stack.data, 'ps4').id;
  assert.equal((await stack.api('POST', '/api/consoles', { host: 'not an address' })).status, 400);
  assert.equal((await stack.api('POST', '/api/consoles', { host: '10.0.0.300' })).status, 400);
  assert.equal((await stack.api('POST', '/api/consoles', { host: '10.0.0.3', port: 70000 })).status, 400);
  assert.equal((await stack.api('POST', '/api/consoles', { host: stack.console.host, port: stack.console.port })).status, 409, 'same address twice');
  assert.equal((await stack.api('POST', '/api/installs', { consoleId: 'nope', packageIds: [id] })).status, 404);
  assert.equal((await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: [] })).status, 400);
  const unknown = await stack.api('POST', '/api/installs', { consoleId: stack.consoleId, packageIds: ['ffffffffffffffff'] });
  assert.equal(unknown.body.jobs.length, 0);
  assert.equal(unknown.body.skipped.length, 1);

  assert.equal((await stack.api('POST', '/api/library/scan', {}, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await stack.api('POST', '/api/library/scan', 'x=1', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await stack.api('POST', '/api/library/scan', '[1,2]')).status, 400);
  assert.equal((await stack.api('GET', '/api/nothing-here')).status, 404);
  assert.equal((await stack.api('DELETE', '/api/library')).status, 405);

  const listing = await stack.get(`/api/fs?path=${encodeURIComponent(stack.dir)}`);
  assert.deepEqual(listing.folders.map((folder) => folder.name).sort(), ['data', 'library']);
  assert.equal((await stack.api('GET', `/api/fs?path=${encodeURIComponent(path.join(stack.dir, 'missing'))}`)).status, 404);
});

// ---- a scripted console, for answers the mock console would never give -------
async function startFakeConsole(t, { version = '1.5.1', check }) {
  const calls = { check: 0, queue: 0 };
  const web = http.createServer((req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (req.url === '/api/version') return reply(200, version);
    if (req.url === '/api/storage') return reply(200, { free: 1, total: 2, used: 1 });
    if (req.url === '/api/queue' && req.method === 'GET') { calls.queue++; return reply(200, { active_id: 0, jobs: [] }); }
    if (req.url === '/api/upload/check') { calls.check++; return check(req, res, reply); }
    return reply(404, { error: 'not here' });
  });
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
  t.after(() => { web.closeAllConnections?.(); web.close(); });
  return { host: '127.0.0.1', port: web.address().port, calls };
}

async function appWithOnePackage(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkgshelf-fake-'));
  const library = path.join(dir, 'library');
  await buildPkg({ path: path.join(library, 'one.pkg'), titleId: 'PPSA90077', title: 'Only One', size: 2 * MiB });
  const app = await createApp({ host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data'), webDir: path.join(dir, 'no-web'), initialLibraryPaths: [library], version: 'test' });
  const { port } = await app.listen();
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, route, body) => {
    const response = await fetch(base + route, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    return response.json();
  };
  await until('scan', async () => (await call('GET', '/api/library')).packages.length === 1);
  return { call };
}

test('a console with PKG Manager older than 1.5 is flagged and never sent a package', async (t) => {
  const fake = await startFakeConsole(t, { version: '1.4.1', check: (req, res, reply) => reply(200, { can_install: true }) });
  const { call } = await appWithOnePackage(t);
  const probe = await call('POST', '/api/consoles/probe', { host: fake.host, port: fake.port });
  assert.equal(probe.online, true);
  assert.equal(probe.supported, false);
  const created = await call('POST', '/api/consoles', { name: 'Old', host: fake.host, port: fake.port });
  const status = await until('status', async () => (await call('GET', '/api/consoles'))[0].status.online && (await call('GET', '/api/consoles'))[0].status);
  assert.equal(status.supported, false);
  const eligibility = await call('GET', `/api/consoles/${created.id}/eligibility`);
  assert.equal(eligibility.supported, false);
  assert.equal(eligibility.refreshing, false);

  const pkg = (await call('GET', '/api/library')).packages[0];
  await call('POST', '/api/installs', { consoleId: created.id, packageIds: [pkg.id] });
  const job = await until('install to fail', async () => (await call('GET', '/api/installs')).jobs.find((entry) => entry.state === 'failed'));
  assert.equal(job.error, 'PKG Manager v1.4.1 is too old for PKG Shelf. Update it to 1.5 or newer.');
  assert.equal(fake.calls.check, 0, 'no eligibility checks against an unsupported console');
});

test('a package the console refuses is asked about once, not in a loop', async (t) => {
  const fake = await startFakeConsole(t, { check: (req, res, reply) => reply(400, { error: 'Invalid package metadata' }) });
  const { call } = await appWithOnePackage(t);
  const created = await call('POST', '/api/consoles', { name: 'Picky', host: fake.host, port: fake.port });
  const items = await until('answer', async () => {
    const data = await call('GET', `/api/consoles/${created.id}/eligibility`);
    return Object.keys(data.items).length === 1 && !data.refreshing ? data.items : null;
  });
  await delay(1500);
  assert.equal(fake.calls.check, 1);
  const [item] = Object.values(items);
  assert.equal(item.can_install, false);
  assert.equal(item.install_disabled_reason, 'Invalid package metadata');
});

test('checks that cannot reach the console back off instead of spinning', async (t) => {
  // Status requests answer; every eligibility check has its connection dropped.
  const fake = await startFakeConsole(t, { check: (req) => req.socket.destroy() });
  const { call } = await appWithOnePackage(t);
  await call('POST', '/api/consoles', { name: 'Flaky', host: fake.host, port: fake.port });
  await until('first check', async () => fake.calls.check >= 1);
  await delay(1500);
  assert.equal(fake.calls.check, 1);
});

test('a rescan that finds nothing new does not rewrite the catalogue cache', async (t) => {
  const stack = await startStack(t, { registerConsole: false });
  const cache = path.join(stack.config.dataDir, 'catalog.json');
  await until('catalogue written', async () => fs.existsSync(cache));
  const before = fs.statSync(cache).mtimeMs;
  await delay(50);
  await stack.api('POST', '/api/library/scan', {});
  await until('rescan', async () => (await stack.get('/api/library')).scan.finishedAt > Date.now() - 2000);
  await delay(600); // longer than the store's write delay
  assert.equal(fs.statSync(cache).mtimeMs, before);

  fs.rmSync(stack.built.ps4.path);
  await stack.api('POST', '/api/library/scan', {});
  await stack.scanned(3);
  await until('cache rewritten after a change', async () => fs.statSync(cache).mtimeMs !== before);
});
