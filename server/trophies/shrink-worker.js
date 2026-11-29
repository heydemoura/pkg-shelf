// Worker side of Shrinker: shrinks one picture per message.

import { parentPort } from 'node:worker_threads';
import { shrinkPng } from './png.js';

parentPort.on('message', async ({ id, png, size }) => {
  const out = await shrinkPng(Buffer.from(png.buffer, png.byteOffset, png.byteLength), size);
  parentPort.postMessage({ id, png: out });
});
