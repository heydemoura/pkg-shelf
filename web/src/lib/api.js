// Thin fetch wrapper for the PKG Shelf API. Errors carry the server's message.
async function request(method, path, body) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('PKG Shelf is not reachable');
  }
  let payload = null;
  try { payload = await response.json(); } catch {}
  if (!response.ok) throw new Error(payload?.error || `Request failed (${response.status})`);
  return payload;
}

export const api = {
  meta: () => request('GET', '/api/meta'),
  library: () => request('GET', '/api/library'),
  scan: () => request('POST', '/api/library/scan', {}),
  settings: () => request('GET', '/api/settings'),
  saveSettings: (patch) => request('PUT', '/api/settings', patch),
  browse: (path) => request('GET', `/api/fs${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  consoles: () => request('GET', '/api/consoles'),
  addConsole: (fields) => request('POST', '/api/consoles', fields),
  updateConsole: (id, fields) => request('PUT', `/api/consoles/${id}`, fields),
  removeConsole: (id) => request('DELETE', `/api/consoles/${id}`),
  refreshConsole: (id) => request('POST', `/api/consoles/${id}/refresh`, {}),
  probeConsole: (fields) => request('POST', '/api/consoles/probe', fields),
  eligibility: (id) => request('GET', `/api/consoles/${id}/eligibility`),
  refreshEligibility: (id) => request('POST', `/api/consoles/${id}/eligibility/refresh`, {}),
  installs: () => request('GET', '/api/installs'),
  trophies: () => request('GET', '/api/trophies'),
  // { auto: true }: only if one is due (automatic sync on, data over two minutes old).
  syncTrophies: (consoleId, options = {}) => request('POST', `/api/consoles/${consoleId}/trophies/sync`, options),
  install: (consoleId, packageIds) => request('POST', '/api/installs', { consoleId, packageIds }),
  uninstalls: () => request('GET', '/api/uninstalls'),
  uninstall: (consoleId, titleId) => request('POST', `/api/consoles/${consoleId}/uninstall`, { titleId }),
  cancelInstall: (id) => request('POST', `/api/installs/${id}/cancel`, {}),
  retryInstall: (id) => request('POST', `/api/installs/${id}/retry`, {}),
  removeInstall: (id) => request('DELETE', `/api/installs/${id}`),
  clearInstalls: () => request('POST', '/api/installs/clear', {}),
};

export const iconUrl = (hash) => (hash ? `/api/icons/${hash}.png` : null);
export const trophyIconUrl = (hash) => (hash ? `/api/trophy-icons/${hash}.png` : null);
