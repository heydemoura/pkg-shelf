// Thin fetch wrapper for the PKG Shelf API. Errors carry the server's message.

// Told when the server asks for the password (a session ended, or the password
// changed on another device); the app then shows its login screen.
let onLocked = () => {};
export function whenLocked(listener) {
  onLocked = listener;
}
export const locked = () => onLocked();
// The sign-in calls answer 401 for a wrong password; that is not a lost session.
const SIGN_IN = new Set(['/api/auth', '/api/auth/login', '/api/auth/logout']);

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
  if (response.status === 401 && !SIGN_IN.has(path)) onLocked();
  if (!response.ok) throw Object.assign(new Error(payload?.error || `Request failed (${response.status})`), { status: response.status });
  return payload;
}

export const api = {
  auth: () => request('GET', '/api/auth'),
  login: (password) => request('POST', '/api/auth/login', { password }),
  logout: () => request('POST', '/api/auth/logout', {}),
  setPassword: (current, password) => request('PUT', '/api/auth/password', { current, password }),
  removePassword: (current) => request('POST', '/api/auth/password/remove', { current }),
  setGuestPassword: (current, password) => request('PUT', '/api/auth/guest-password', { current, password }),
  removeGuestPassword: (current) => request('POST', '/api/auth/guest-password/remove', { current }),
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
  forgetInstalled: (id, titleId) => request('POST', `/api/consoles/${id}/forget`, { titleId }),
  refreshEligibility: (id) => request('POST', `/api/consoles/${id}/eligibility/refresh`, {}),
  installs: () => request('GET', '/api/installs'),
  trophies: () => request('GET', '/api/trophies'),
  // { auto: true }: only if one is due (automatic sync on, data over two minutes old).
  syncTrophies: (consoleId, options = {}) => request('POST', `/api/consoles/${consoleId}/trophies/sync`, options),
  install: (consoleId, packageIds) => request('POST', '/api/installs', { consoleId, packageIds }),
  hltb: () => request('GET', '/api/hltb'),
  // Also asks the server to look the title up next if it has not been yet.
  hltbTitle: (titleId) => request('GET', `/api/hltb/${encodeURIComponent(titleId)}`),
  refreshHltb: (titleId) => request('POST', `/api/hltb/${encodeURIComponent(titleId)}/refresh`, {}),
  searchHltb: (titleId, text) => request('POST', `/api/hltb/${encodeURIComponent(titleId)}/search`, { text }),
  // gameId: a game ID from the search, null for "not on HowLongToBeat", 'auto' to let PKG Shelf pick.
  chooseHltb: (titleId, gameId) => request('PUT', `/api/hltb/${encodeURIComponent(titleId)}`, { gameId }),
  uninstalls: () => request('GET', '/api/uninstalls'),
  uninstall: (consoleId, titleId) => request('POST', `/api/consoles/${consoleId}/uninstall`, { titleId }),
  cancelInstall: (id) => request('POST', `/api/installs/${id}/cancel`, {}),
  retryInstall: (id) => request('POST', `/api/installs/${id}/retry`, {}),
  removeInstall: (id) => request('DELETE', `/api/installs/${id}`),
  clearInstalls: () => request('POST', '/api/installs/clear', {}),
};

export const iconUrl = (hash) => (hash ? `/api/icons/${hash}.png` : null);
// The package file itself (server: sendDownload), saved by the browser under its own name.
export const downloadUrl = (packageId) => `/api/packages/${encodeURIComponent(packageId)}/download`;
export const trophyIconUrl = (hash) => (hash ? `/api/trophy-icons/${hash}.png` : null);
