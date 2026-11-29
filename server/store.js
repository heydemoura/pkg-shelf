// Small JSON document store: whole-file, atomic (write temp + rename), debounced.
// PKG Shelf keeps a handful of small documents (consoles, settings, install
// history, catalogue cache), so a database would only add a dependency.
import fs from 'node:fs';
import path from 'node:path';

export class JsonStore {
  #file;
  #timer = null;
  #writing = Promise.resolve();
  #dirty = false;

  constructor(file, defaults) {
    this.#file = file;
    this.data = structuredClone(defaults);
    try {
      const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (loaded && typeof loaded === 'object') this.data = { ...this.data, ...loaded };
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // Keep the unreadable file for inspection instead of silently overwriting it.
        try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
      }
    }
  }

  // Mark the document as changed; it is written shortly after.
  touch(delayMs = 250) {
    this.#dirty = true;
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.flush();
    }, delayMs);
    this.#timer.unref?.();
  }

  flush() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (!this.#dirty) return this.#writing;
    this.#dirty = false;
    const payload = JSON.stringify(this.data);
    this.#writing = this.#writing.then(async () => {
      const temporary = `${this.#file}.${process.pid}.tmp`;
      await fs.promises.mkdir(path.dirname(this.#file), { recursive: true });
      await fs.promises.writeFile(temporary, payload);
      await fs.promises.rename(temporary, this.#file);
    }).catch((error) => {
      console.error(`[store] could not write ${this.#file}: ${error.message}`);
    });
    return this.#writing;
  }

  flushSync() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (!this.#dirty) return;
    this.#dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(this.data));
      fs.renameSync(temporary, this.#file);
    } catch (error) {
      console.error(`[store] could not write ${this.#file}: ${error.message}`);
    }
  }
}
