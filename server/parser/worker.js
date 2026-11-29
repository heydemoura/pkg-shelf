// Worker side of createPkgParser(): runs the synchronous parser off the main thread.

import { parentPort } from 'node:worker_threads';
import { createSyncPkgParser } from './index.js';

const parser = createSyncPkgParser();

parentPort.on('message', ({ id, op, filePath, meta }) => {
  try {
    if (op === 'parse') {
      parentPort.postMessage({ id, value: parser.parse(filePath) });
    } else if (op === 'icon') {
      const icon = parser.readIcon(filePath, meta);
      parentPort.postMessage({ id, value: icon }, icon ? [icon.buffer] : []);
    } else {
      parentPort.postMessage({ id, value: null }); // ping
    }
  } catch (error) {
    // Custom properties such as `code` do not survive structured cloning of an Error.
    const fields = { name: error?.name, message: error?.message ?? String(error) };
    for (const key of ['code', 'errno', 'syscall', 'path']) {
      if (error?.[key] !== undefined) fields[key] = error[key];
    }
    parentPort.postMessage({ id, error: fields });
  }
});
