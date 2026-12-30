// Number and text formatting. formatBytes, formatEta and formatVersion match
// PKG Manager's web UI (frontend/src/utils/formatters.js) so sizes and versions
// read the same in both tools.
export function formatBytes(bytes) {
  const b = Number(bytes);
  if (!b || b <= 0 || !isFinite(b)) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(k)), sizes.length - 1);
  return parseFloat((b / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

export function formatEta(seconds) {
  if (!seconds || seconds <= 0 || !isFinite(seconds)) return null;
  const s = Math.ceil(seconds);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function formatVersion(ver) {
  if (!ver) return '';
  const clean = String(ver).trim().replace(/^v+/i, '');
  return clean ? `v${clean}` : '';
}

export function formatSpeed(bytesPerSecond) {
  return bytesPerSecond > 0 ? `${formatBytes(bytesPerSecond)}/s` : '';
}

export function formatDuration(ms) {
  if (!ms || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

export function formatDate(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function formatDateTime(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function timeAgo(ms, now = Date.now()) {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function sdkHex(value) {
  return value ? `0x${(value >>> 0).toString(16).padStart(8, '0')}` : '';
}

export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export const KIND_LABEL = { base: 'Base', update: 'Update', dlc: 'DLC', unknown: 'Package' };

// PKG Manager 1.5 added the console-side queue that remote installs rely on.
export const tooOldText = (version) => `PKG Manager${version ? ` v${String(version).replace(/^v/i, '')}` : ''} is too old for PKG Shelf. Update it to 1.5 or newer.`;
// What a console runs to take installs, and the platforms it takes.
export const isSwitch = (console_) => console_?.type === 'switch';
export const PLATFORM_NAME = { PS5: 'PS5', PS4: 'PS4', Switch: 'Nintendo Switch' };
export const isPs4 = (console_) => console_?.type === 'ps4';
export const isPs5 = (console_) => Boolean(console_) && !isSwitch(console_) && !isPs4(console_);
export const installerName = (console_) => (isSwitch(console_) ? 'DBI' : isPs4(console_) ? "GoldHEN's FTP server" : 'PKG Manager');
export const fitsConsole = (console_, platform) => (isPs4(console_) ? platform === 'PS4' : isSwitch(console_) === (platform === 'Switch'));
// Where packages copied to a PS4 are installed from.
export const PS4_INSTALL_STEP = 'open Package Installer in GoldHEN > Debug Settings, with its source set to HDD or All';
export const isOutdated = (console_) => Boolean(console_?.status?.online && console_.status.supported === false);
