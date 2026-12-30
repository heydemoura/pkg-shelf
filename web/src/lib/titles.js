// Groups packages into titles (base + updates + DLC) and derives the badges shown
// on the shelf. The grouping, sorting and "what is new for this console" rules are
// a port of PKG Manager's groupedTitles memo (frontend/src/App.jsx) and
// getLocalizedTitle (frontend/src/utils/title.js), GPL-3.0.
import { formatVersion } from './format.js';

export const PENDING_STATES = new Set(['queued', 'checking', 'waiting', 'preparing', 'installing', 'canceling']);
export const ACTIVE_STATES = new Set(['checking', 'waiting', 'preparing', 'installing', 'canceling']);
export const FINISHED_STATES = new Set(['completed', 'failed', 'canceled']);

const GENERIC_TITLES = new Set(['Package', 'Unknown Package']);

export function getLocalizedTitle(pkg) {
  if (!pkg) return '';
  const loc = pkg.localized_titles;
  if (!loc || typeof loc !== 'object' || Object.keys(loc).length === 0) return pkg.title_name || '';
  const navLangs = (typeof navigator !== 'undefined' && Array.isArray(navigator.languages) && navigator.languages.length > 0)
    ? navigator.languages
    : [(typeof navigator !== 'undefined' && navigator.language) || 'en-US'];
  const entries = Object.entries(loc);
  const primaryOf = (tag) => tag.split('-')[0].split('_')[0].toLowerCase();
  for (const lang of navLangs) {
    if (!lang) continue;
    const wanted = lang.trim().toLowerCase();
    for (const [key, value] of entries) if (key.toLowerCase() === wanted && value) return value;
  }
  for (const lang of navLangs) {
    if (!lang) continue;
    for (const [key, value] of entries) if (primaryOf(key) === primaryOf(lang) && value) return value;
  }
  if (pkg.default_language) {
    const wanted = pkg.default_language.trim().toLowerCase();
    for (const [key, value] of entries) if (key.toLowerCase() === wanted && value) return value;
    for (const [key, value] of entries) if (primaryOf(key) === primaryOf(wanted) && value) return value;
  }
  for (const [key, value] of entries) if (key.toLowerCase().startsWith('en') && value) return value;
  if (pkg.title_name && !GENERIC_TITLES.has(pkg.title_name)) return pkg.title_name;
  return entries[0]?.[1] || pkg.title_name || '';
}

const compareVersionsDesc = (a, b) => {
  // Switch packages carry a plain counter next to the version people see.
  if (a.content_version !== undefined && b.content_version !== undefined) return b.content_version - a.content_version;
  const left = (a.app_version || '').replace(/^v/i, '');
  const right = (b.app_version || '').replace(/^v/i, '');
  return right.localeCompare(left, undefined, { numeric: true, sensitivity: 'base' });
};

export function groupKey(pkg) {
  const id = (pkg.title_id || '').trim().toUpperCase();
  if (id && id !== 'UNKNOWN') return id;
  if (pkg.title_name && !GENERIC_TITLES.has(pkg.title_name)) return pkg.title_name;
  return pkg.filename || pkg.path || 'unknown';
}

function matches(pkg, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  if (Object.values(pkg.localized_titles || {}).some((value) => typeof value === 'string' && value.toLowerCase().includes(q))) return true;
  return [pkg.title_name, pkg.title_id, pkg.content_id, pkg.app_version, pkg.pkg_type, pkg.publisher, pkg.filename]
    .some((value) => value && value.toLowerCase().includes(q));
}

// eligibility: { [packageId]: { can_install, install_disabled_reason, is_installed, installed_version } } for the
// target console, or null when no console is selected / reachable.
export function decorate(pkg, eligibility) {
  const info = eligibility?.[pkg.id];
  return {
    ...pkg,
    title_name: getLocalizedTitle(pkg) || pkg.title_name,
    known: Boolean(info),
    is_installed: Boolean(info?.is_installed),
    installed_version: info?.installed_version || '',
    can_install: info ? info.can_install !== false : undefined,
    // The title page says it once for the whole game when the console is of the other kind.
    install_disabled_reason: info?.other_platform ? '' : info?.install_disabled_reason || '',
    is_dlc_installed: pkg.pkg_type === 'dlc' && (info?.install_disabled_reason === 'DLC is already installed' || Boolean(info?.is_current)),
    // Switch: PKG Shelf installed this version (or a newer one) itself. It can still be sent again.
    is_current: Boolean(info?.is_current),
    installed_at: info?.installed_at || 0,
    copied_at: info?.copied_at || 0, // PS4: waiting in the console's package folder
    other_platform: Boolean(info?.other_platform), // the target console can't run it
  };
}

export function groupTitles(packages, { eligibility = null, query = '', platform = 'all', status = 'all', sortBy = 'name-asc' } = {}) {
  const trimmed = query.trim();
  const groupMap = new Map();
  for (const raw of packages) {
    if (raw.filename && raw.filename.startsWith('.')) continue;
    // Only the first part of a split package is listed, like PKG Manager does.
    if (raw.is_multipart && raw.part_index > 1) continue;
    const key = groupKey(raw);
    if (!groupMap.has(key)) groupMap.set(key, []);
    groupMap.get(key).push(decorate(raw, eligibility));
  }

  const groups = [];
  for (const [key, items] of groupMap) {
    const bases = items.filter((p) => p.pkg_type === 'base').sort(compareVersionsDesc);
    const base = bases[0] || null;
    const updates = items.filter((p) => p.pkg_type === 'update').sort(compareVersionsDesc);
    const dlcs = items.filter((p) => p.pkg_type === 'dlc').sort((a, b) => a.title_name.localeCompare(b.title_name));
    const others = items.filter((p) => !['base', 'update', 'dlc'].includes(p.pkg_type));
    const primaryPkg = base || updates[0] || dlcs[0] || others[0] || items[0];
    const imagePkg = primaryPkg.has_icon ? primaryPkg : items.find((p) => p.has_icon) || primaryPkg;
    const nonGeneric = [base, updates[0], dlcs[0], ...items].map((p) => p?.title_name).find((t) => t && !GENERIC_TITLES.has(t));
    const titleName = nonGeneric || primaryPkg.title_name || primaryPkg.filename || 'Unknown Package';
    const totalSize = items.reduce((sum, p) => sum + (Number(p.total_pkg_size || p.file_size) || 0), 0);
    const known = items.some((p) => p.known);

    const isBaseInstalled = base ? base.is_installed : items.some((p) => p.is_installed);
    const installedVersion = formatVersion(base ? base.installed_version : (items.find((p) => p.installed_version) || {}).installed_version || '');
    const upToDate = (p) => p.is_current || p.can_install === false;
    const hasNewBase = Boolean(base) && (!isBaseInstalled || !upToDate(base));
    const isLatestUpdateInstalled = updates.length > 0 && isBaseInstalled && (updates[0].is_current ||
      (updates[0].can_install === false && updates[0].install_disabled_reason === 'Installed version is same or newer'));
    const hasNewUpdate = isBaseInstalled && updates.length > 0 && !isLatestUpdateInstalled;
    const uninstalledDlcs = dlcs.filter((d) => !d.is_dlc_installed);
    const areAllDlcsInstalled = dlcs.length > 0 && isBaseInstalled && uninstalledDlcs.length === 0;
    const hasNewDlc = isBaseInstalled && dlcs.length > 0 && uninstalledDlcs.length > 0;
    const isBaseUpToDate = isBaseInstalled && (!base || upToDate(base));
    const isEverythingInstalled = known && isBaseUpToDate && (updates.length === 0 || isLatestUpdateInstalled) && (dlcs.length === 0 || areAllDlcsInstalled);

    groups.push({
      id: key,
      title_id: primaryPkg.title_id || '',
      title_name: titleName,
      platform: primaryPkg.platform || items.find((p) => p.platform)?.platform || null,
      primaryPkg, imagePkg, icon: imagePkg.icon || null,
      base, bases, updates, dlcs, others, items,
      latestUpdateVersion: updates[0]?.app_version ? formatVersion(updates[0].app_version) : null,
      latestMtime: Math.max(...items.map((p) => Number(p.mtime) || 0)),
      totalSize,
      known,
      otherPlatform: items.some((p) => p.other_platform),
      isBaseInstalled, installedVersion, hasNewBase, isLatestUpdateInstalled, hasNewUpdate,
      uninstalledDlcs, areAllDlcsInstalled, hasNewDlc, isEverythingInstalled,
      hasNewContent: known && (isBaseInstalled ? (hasNewUpdate || hasNewDlc) : false),
    });
  }

  const visible = groups.filter((group) => {
    if (platform !== 'all' && group.platform !== platform) return false;
    if (status === 'installed' && !group.isBaseInstalled) return false;
    if (status === 'missing' && (group.isBaseInstalled || group.otherPlatform)) return false;
    if (status === 'new' && !group.hasNewContent) return false;
    return !trimmed || group.items.some((pkg) => matches(pkg, trimmed));
  });

  const byName = (a, b) => a.title_name.localeCompare(b.title_name, undefined, { sensitivity: 'base', numeric: true });
  visible.sort((a, b) => {
    if (sortBy === 'name-desc') return byName(b, a);
    if (sortBy === 'date-desc') return b.latestMtime - a.latestMtime || byName(a, b);
    if (sortBy === 'date-asc') return a.latestMtime - b.latestMtime || byName(a, b);
    if (sortBy === 'size-desc') return b.totalSize - a.totalSize || byName(a, b);
    if (sortBy === 'size-asc') return a.totalSize - b.totalSize || byName(a, b);
    return byName(a, b);
  });
  return { groups: visible, total: groups.length };
}

// Mirrors canQueuePackage in PKG Manager (frontend/src/utils/installQueue.js):
// an update or DLC may be queued behind its own base even though the console
// still answers "Base package is not installed".
export function canQueue(pkg, jobs, consoleId) {
  const mine = jobs.filter((job) => job.consoleId === consoleId);
  if (mine.some((job) => job.package_id === pkg.id && PENDING_STATES.has(job.state))) return false;
  if (pkg.is_multipart) return false;
  if (pkg.can_install !== false) return true;
  const missingBase = /Base (package|game).*(not installed|aborted)/i.test(pkg.install_disabled_reason || '');
  return missingBase && mine.some((job) => job.title_id === pkg.title_id && job.kind === 'base' &&
    (PENDING_STATES.has(job.state) || job.state === 'completed'));
}

export const isQueued = (pkg, jobs, consoleId) =>
  jobs.some((job) => job.consoleId === consoleId && job.package_id === pkg.id && PENDING_STATES.has(job.state));

// Short label for a package that cannot be installed right now.
export function disabledLabel(pkg) {
  const reason = pkg.install_disabled_reason || '';
  if (pkg.other_platform) return 'Other Console';
  if (pkg.is_multipart) return 'Multi-part';
  if (/Leftovers detected/i.test(reason)) return 'Leftovers Found';
  if (/aborted/i.test(reason)) return 'Base Aborted';
  if (/Base (package|game) is not installed/i.test(reason)) return 'Base Required';
  if (reason === 'Installed version is same or newer') return pkg.pkg_type === 'base' ? 'Installed' : 'Up to Date';
  if (reason === 'DLC is already installed' || reason === 'Application is already installed') return 'Installed';
  return 'Unavailable';
}
