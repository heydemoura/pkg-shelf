// HTTP client for the REST API of a console running PKG Manager (port 8844).
// Mirrors the calls PKG Manager's own web UI makes: frontend/src/api/{health,
// storage,queue,directInstall,installer}.js in itsPLK/ps5-pkg-manager.

// PKG Manager 1.5.0 added the console-side install queue that installs started
// from another machine rely on (/api/queue, owner-bound browser jobs, attach).
export const MIN_PKG_MANAGER = '1.5.0';

export function versionAtLeast(version, minimum) {
  const parts = (value) => String(value || '').trim().replace(/^v/i, '').split(/[.-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const have = parts(version);
  const need = parts(minimum);
  for (let i = 0; i < 3; i++) {
    if ((have[i] || 0) !== (need[i] || 0)) return (have[i] || 0) > (need[i] || 0);
  }
  return true;
}

export function tooOldMessage(version) {
  const shown = version ? ` v${String(version).replace(/^v/i, '')}` : '';
  return `PKG Manager${shown} is too old for PKG Shelf. Update it to 1.5 or newer.`;
}

export class ConsoleError extends Error {
  constructor(message, { status = 0, unreachable = false } = {}) {
    super(message);
    this.status = status;
    this.unreachable = unreachable;
  }
}

function describeNetworkError(error) {
  const code = error?.cause?.code || error?.code || '';
  if (error?.name === 'TimeoutError' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'Console did not answer in time';
  if (code === 'ECONNREFUSED') return 'Connection refused. Is PKG Manager running on the console?';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'Console is unreachable on the network';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Host name could not be resolved';
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return 'Connection to the console was interrupted';
  if (error?.cause?.message === 'bad port') return 'That port cannot be used for PKG Manager';
  return error?.cause?.message || error?.message || 'Network error';
}

export class ConsoleClient {
  constructor({ host, port = 8844 }) {
    this.host = host;
    this.port = port;
    this.base = `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
  }

  async #request(pathname, { method = 'GET', json, body, headers = {}, timeout = 8000, text = false } = {}) {
    let response;
    try {
      response = await fetch(this.base + pathname, {
        method,
        headers: json !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
        body: json !== undefined ? JSON.stringify(json) : body,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      throw new ConsoleError(describeNetworkError(error), { unreachable: true });
    }
    let payload;
    try {
      payload = text ? await response.text() : await response.json();
    } catch {
      throw new ConsoleError(`Unexpected reply from the console (HTTP ${response.status})`, { status: response.status });
    }
    return { response, payload };
  }

  async version() {
    const { response, payload } = await this.#request('/api/version', { text: true, timeout: 4000 });
    const value = String(payload).trim();
    if (!response.ok || !value || /<!doctype|<html/i.test(value) || value.length > 32) {
      throw new ConsoleError('This address does not look like PKG Manager', { status: response.status });
    }
    return value;
  }

  async storage() {
    const { response, payload } = await this.#request('/api/storage', { timeout: 5000 });
    if (!response.ok) throw new ConsoleError(`Storage request failed (HTTP ${response.status})`, { status: response.status });
    return payload;
  }

  async poll() {
    const { response, payload } = await this.#request('/api/poll', { timeout: 5000 });
    if (!response.ok) throw new ConsoleError(`Status request failed (HTTP ${response.status})`, { status: response.status });
    return payload;
  }

  // ---- install queue -----------------------------------------------------
  async #queue(pathname, json) {
    const { response, payload } = await this.#request('/api/queue' + pathname, json === undefined ? { timeout: 15000 } : { method: 'POST', json, timeout: 15000 });
    if (!response.ok || payload.success === false) {
      throw new ConsoleError(payload.error || 'Queue request failed', { status: response.status });
    }
    return payload;
  }
  queue() { return this.#queue(''); }
  enqueue(jobs) { return this.#queue('', { jobs }); }
  cancelJob(id) { return this.#queue('/cancel', { id }); }
  attach(id, owner, livePath) { return this.#queue('/attach', { id, owner, path: livePath }); }
  heartbeat(owner) { return this.#queue('/heartbeat', { owner }); }
  disconnect(owner) { return this.#queue('/disconnect', { owner }); }

  // ---- direct install ----------------------------------------------------
  async check(details) {
    const { response, payload } = await this.#request('/api/upload/check', { method: 'POST', json: details, timeout: 10000 });
    if (!response.ok) throw new ConsoleError(payload.error || 'Could not check package installation', { status: response.status });
    return payload;
  }

  async uploadInit(fields) {
    const { response, payload } = await this.#request('/api/upload/init', { method: 'POST', json: fields, timeout: 15000 });
    if (!response.ok || !payload.success) {
      throw new ConsoleError(payload.error || `Init failed: ${response.status}`, { status: response.status });
    }
    return payload;
  }

  async uploadIcon(owner, sessionId, png) {
    const { response } = await this.#request('/api/upload/icon', {
      method: 'POST',
      body: png,
      headers: { 'Content-Type': 'image/png', 'X-Direct-Owner': owner, 'X-Direct-Session': sessionId },
      timeout: 15000,
    });
    if (!response.ok) throw new ConsoleError('Could not share package icon', { status: response.status });
  }

  async uploadStatus() {
    const { response, payload } = await this.#request('/api/upload/status', { timeout: 8000 });
    if (!response.ok) throw new ConsoleError(`Status failed: ${response.status}`, { status: response.status });
    return payload;
  }

  async uploadCancel(owner, sessionId) {
    const { response, payload } = await this.#request('/api/upload/cancel', { method: 'POST', json: { owner, session_id: sessionId }, timeout: 8000 });
    if (!response.ok) throw new ConsoleError(payload.error || `Cancel failed: ${response.status}`, { status: response.status });
    return payload;
  }

  uploadSocketUrl(wsPort) {
    const host = this.host.includes(':') && !this.host.startsWith('[') ? `[${this.host}]` : this.host;
    return `ws://${host}:${wsPort || 18842}/ws/upload`;
  }
}
