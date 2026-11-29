// The installable app: manifest, icons, iOS tags and the service worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const PUBLIC = new URL('../web/public/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, PUBLIC));
const pngSize = (buffer) => {
  assert.equal(buffer.readUInt32BE(0), 0x89504e47, 'a PNG');
  return [buffer.readUInt32BE(16), buffer.readUInt32BE(20), buffer[25]]; // width, height, colour type
};

test('the manifest makes the app installable as a standalone app', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.name, 'PKG Shelf');
  assert.ok(manifest.short_name.length <= 12, 'fits under a home-screen icon');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.start_url.startsWith(manifest.scope));
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
  const wanted = ['192x192 any', '512x512 any', '192x192 maskable', '512x512 maskable'];
  assert.deepEqual(manifest.icons.map((icon) => `${icon.sizes} ${icon.purpose}`).sort(), wanted.sort());
  for (const icon of manifest.icons) {
    const [width, height, type] = pngSize(read(icon.src.slice(1)));
    assert.equal(`${width}x${height}`, icon.sizes, icon.src);
    if (icon.purpose === 'maskable') assert.equal(type, 2, `${icon.src} is opaque, since launchers crop it`);
  }
  for (const shortcut of manifest.shortcuts) assert.match(shortcut.url, /^\/(installs|trophies|consoles)$/);
});

test('the page links the manifest, and iOS gets its icon and standalone tags', () => {
  const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png"/);
  assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /viewport-fit=cover/);
  const [width, height, type] = pngSize(read('icons/apple-touch-icon.png'));
  assert.deepEqual([width, height, type], [180, 180, 2], 'iOS wants an opaque 180x180 icon');
});

test('the service worker caches pages only and leaves the API and live events alone', async () => {
  const listeners = {};
  const cache = new Map();
  const handled = [];
  const self = { addEventListener: (type, fn) => { listeners[type] = fn; }, location: { origin: 'https://pkgshelf.test' } };
  const caches = {
    open: async () => ({ addAll: async (urls) => urls.forEach((url) => cache.set(url, 'shell')), put: async (key, value) => cache.set(key, value) }),
    match: async (key) => cache.get(key),
    keys: async () => ['pkgshelf-v1'],
  };
  vm.runInNewContext(read('sw.js').toString(), { self, caches, fetch: async () => { throw new Error('offline'); }, URL, Response, Promise, setTimeout });
  assert.deepEqual(Object.keys(listeners).sort(), ['activate', 'fetch', 'install']);

  const event = (url, mode, method = 'GET') => ({ request: { url, mode, method }, respondWith: (response) => handled.push([url, response]) });
  listeners.fetch(event('https://pkgshelf.test/api/events', 'cors'));
  listeners.fetch(event('https://pkgshelf.test/api/library', 'cors'));
  listeners.fetch(event('https://pkgshelf.test/api/consoles/x/uninstall', 'cors', 'POST'));
  listeners.fetch(event('https://pkgshelf.test/assets/index.js', 'no-cors'));
  assert.equal(handled.length, 0, 'API calls, events and build files go straight to the network');

  // Offline with nothing cached: a page that says so.
  listeners.fetch(event('https://pkgshelf.test/trophies', 'navigate'));
  const offline = await handled[0][1];
  assert.equal(offline.status, 503);
  assert.match(await offline.text(), /can't reach its server/);

  // Once the page is cached, every route opens from it.
  cache.set('/', 'cached page');
  listeners.fetch(event('https://pkgshelf.test/title/PPSA01474', 'navigate'));
  assert.equal(await handled[1][1], 'cached page');
});
