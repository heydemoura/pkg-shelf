// One title: cover, metadata read from the package, and every package the library
// holds for it (base, updates, DLC) with install actions for the target console.
// Structure follows PKG Manager's title detail view.
import React, { useMemo, useState } from 'react';
import { useApp } from '../lib/store.jsx';
import { useAuth } from '../lib/auth.jsx';
import { Link, useRouter } from '../lib/router.jsx';
import { canQueue, disabledLabel, groupTitles, isQueued, PENDING_STATES } from '../lib/titles.js';
import { PLATFORM_NAME, PS4_INSTALL_STEP, formatBytes, formatDate, formatVersion, plural, sdkHex, fitsConsole, installerName, isOutdated, isPs4, isPs5, isSwitch, tooOldText } from '../lib/format.js';
import { DotLoader, Led, SectionHeading } from '../components/dot.jsx';
import { Banner, Button, Chip, Cover, DownloadLink, EmptyState, Icon, Modal, PlatformBadge } from '../components/ui.jsx';
import { consoleTone } from '../components/layout.jsx';
import { TitleTrophies } from '../components/trophies.jsx';
import { HowLongToBeat } from '../components/hltb.jsx';
import { setIdForTitle } from '../lib/trophies.js';

const CATEGORY_HINT = { gd: 'game', gp: 'patch', ac: 'additional content', al: 'additional license', bd: 'disc game', gc: 'game content', wt: 'web app', gda: 'system app', gdc: 'non-game app' };
const CONTAINER_LABEL = { CNT: 'CNT (PS4 layout)', FIH: 'FIH (PS5 layout)', LIH: 'LIH (PS5 patch layout)', MPKG: 'PS5MPKG1 (multi-part)', NSP: 'NSP', NSZ: 'NSZ (compressed)', XCI: 'XCI (game card image)', XCZ: 'XCZ (compressed game card image)' };

const fileType = (pkg) => `.${pkg.filename.split('.').pop().toLowerCase()}`;

// USB extended storage takes PS4 titles only (PKG Manager: utils/installStorage.js).
function maxFree(storage, platform) {
  if (!storage) return null;
  let free = storage.internal?.free ?? storage.free ?? 0;
  if (storage.nvme?.available) free = Math.max(free, storage.nvme.free ?? 0);
  if (platform === 'PS4' && storage.usb?.available) free = Math.max(free, storage.usb.free ?? 0);
  return free;
}

function useInstallActions() {
  const { target, installs, install } = useApp();
  const online = Boolean(target?.status?.online);
  const busy = target ? installs.some((job) => job.consoleId === target.id && PENDING_STATES.has(job.state)) : false;
  const verb = busy ? 'Queue' : isPs4(target) ? 'Copy' : 'Install';

  // What the button for one package should say and whether it can be pressed.
  const describe = (pkg, noun) => {
    if (!target) return { disabled: true, label: 'No Console' };
    if (isQueued(pkg, installs, target.id)) return { disabled: true, label: 'Queued', queued: true };
    if (!fitsConsole(target, pkg.platform)) return { disabled: true, label: pkg.platform === 'Switch' ? 'Needs a Switch' : isPs4(target) ? 'Needs a PS5' : 'Needs a PlayStation' };
    // DBI is usually opened after pressing Install: the queue waits for it.
    if (isSwitch(target)) return { disabled: false, label: pkg.is_current ? `${noun === 'Base' ? 'Install' : verb} again` : `${verb} ${noun}` };
    if (!online) return { disabled: true, label: 'Console Offline' };
    if (isPs4(target)) {
      if (pkg.is_multipart) return { disabled: true, label: disabledLabel(pkg) };
      if (pkg.is_current) return { disabled: true, label: 'Installed' };
      if (pkg.copied_at) return { disabled: true, label: 'Copied', reason: 'Now install it on the PS4' };
      return { disabled: false, label: `${verb} ${noun}` };
    }
    if (isOutdated(target)) return { disabled: true, label: 'Update PKG Manager', outdated: true };
    const free = maxFree(target.status.storage, pkg.platform);
    if (free !== null && free < (pkg.total_pkg_size || pkg.file_size)) return { disabled: true, label: 'No Space', reason: `Needs ${formatBytes(pkg.total_pkg_size || pkg.file_size)}, ${formatBytes(free)} free` };
    if (canQueue(pkg, installs, target.id)) return { disabled: false, label: `${verb} ${noun}` };
    return { disabled: true, label: disabledLabel(pkg), reason: pkg.install_disabled_reason };
  };
  const run = (packages) => target && install(target.id, packages);
  return { target, online, busy, verb, describe, run };
}

function PackageRow({ pkg, noun, tone, title, actions }) {
  const { describe, run } = actions;
  const { guest } = useAuth();
  const state = describe(pkg, noun);
  const palette = {
    purple: ['border-purple-500/30', 'bg-purple-950/40 text-purple-300', 'purple'],
    blue: ['border-blue-500/30', 'bg-blue-950/40 text-blue-300', 'primary'],
    zinc: ['border-white/10', 'bg-white/5 text-zinc-400', 'primary'],
  }[tone];
  return (
    <div className="rounded p-4 sm:p-5 bg-ps-card border border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
      <div className="flex items-center gap-4 sm:gap-5 min-w-0 flex-1">
        <div className={`w-14 h-14 rounded overflow-hidden bg-black/50 border shrink-0 relative ${palette[0]}`}>
          <div className={`absolute inset-0 flex items-center justify-center font-black text-[10px] tracking-wider ${palette[1]}`}>{noun.toUpperCase()}</div>
          {pkg.icon && <img src={`/api/icons/${pkg.icon}.png`} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-x-2.5 gap-y-1 flex-wrap">
            <span className="text-base font-bold text-white">{title}</span>
            <span className="text-xs sm:text-sm font-mono text-zinc-400">({formatBytes(pkg.file_size)})</span>
            {pkg.platform !== 'Switch' && pkg.sdk_target && <Chip tone="cyan" mono className="!text-[10px] !py-0.5 !px-2">SDK target: {pkg.sdk_target}</Chip>}
            {pkg.is_multipart && <Chip tone="amber" className="!text-[10px] !py-0.5 !px-2">Part {pkg.part_index} of {pkg.total_parts}</Chip>}
          </div>
          <p className="text-xs font-mono text-zinc-500 truncate mt-0.5" title={pkg.path}>{pkg.relative || pkg.filename}</p>
          {!guest && state.disabled && !state.queued && (state.reason || pkg.install_disabled_reason) ? (
            <p className="text-xs text-amber-400 mt-1">• {state.reason || pkg.install_disabled_reason}</p>
          ) : null}
        </div>
      </div>
      {guest ? (
        <DownloadLink pkg={pkg} tone={palette[2]} label="Download" className="sm:shrink-0 font-bold" />
      ) : (
      <div className="flex items-stretch gap-2.5 sm:shrink-0">
        <Button tone={palette[2]} disabled={state.disabled} onClick={() => run([pkg])} className="flex-1 sm:flex-none font-bold">
          {state.queued && <Led tone="#a1a1aa" pulse />}
          {state.label}
        </Button>
        <DownloadLink pkg={pkg} compact />
      </div>
      )}
    </div>
  );
}

function DlcCard({ pkg, actions, icon }) {
  const state = actions.describe(pkg, 'DLC');
  const { guest } = useAuth();
  return (
    <div className={`w-full flex flex-col justify-between rounded p-2.5 border ${pkg.is_dlc_installed ? 'card-darked-out' : 'bg-ps-card border-white/10'}`}>
      <div>
        <Cover icon={pkg.icon || icon} title={pkg.title_name}>
          {pkg.is_dlc_installed && <span className="absolute top-2 left-2 z-20 px-2 py-0.5 rounded bg-emerald-600/90 text-[10px] font-bold text-white border border-emerald-400/30">INSTALLED</span>}
          <span className="absolute bottom-2 right-2 z-20 text-[10px] font-bold px-1.5 py-0.5 rounded border bg-emerald-950/80 text-emerald-300/90 border-emerald-800/40">DLC</span>
        </Cover>
        <h4 className="text-sm font-bold text-white truncate mt-2" title={pkg.title_name}>{pkg.title_name || 'DLC'}</h4>
        <div className="text-xs text-zinc-400 font-mono flex items-center justify-between mt-0.5">
          <span className="truncate" title={pkg.content_id}>{pkg.content_id.slice(-16) || 'DLC'}</span>
          <span className="text-zinc-500 whitespace-nowrap pl-2">{formatBytes(pkg.file_size)}</span>
        </div>
        {!guest && state.disabled && !state.queued && (state.reason || pkg.install_disabled_reason) ? (
          <p className="text-[11px] text-amber-400 mt-1 truncate" title={state.reason || pkg.install_disabled_reason}>• {state.reason || pkg.install_disabled_reason}</p>
        ) : null}
      </div>
      {guest ? (
        <DownloadLink pkg={pkg} size="sm" tone="emerald" label="Download" className="mt-3 w-full font-bold !py-2 !text-xs sm:!text-sm" />
      ) : (
      <div className="mt-3 flex items-stretch gap-2">
        <Button tone="emerald" size="sm" disabled={state.disabled} onClick={() => actions.run([pkg])} className="flex-1 min-w-0 font-bold !py-2 !text-xs sm:!text-sm">
          {state.label}
        </Button>
        <DownloadLink pkg={pkg} size="sm" compact />
      </div>
      )}
    </div>
  );
}

// Removes the game from the target console (see server/uninstall). Shown once
// the console reports the base as installed.
function UninstallAction({ group }) {
  const { target, uninstalls, uninstall, pendingInstalls } = useApp();
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  if (!isPs5(target) || !group.base || !group.isBaseInstalled) return null;
  const job = uninstalls.find((entry) => entry.consoleId === target.id && entry.title_id === group.title_id);
  const running = job?.state === 'running';
  const online = Boolean(target.status?.online);
  const reason = running || !online ? ''
    : uninstalls.some((entry) => entry.consoleId === target.id && entry.state === 'running') ? 'Another game is being uninstalled'
    : pendingInstalls.some((entry) => entry.consoleId === target.id) ? 'Available once the install queue for this console is done'
    : '';
  const confirm = async () => {
    setSending(true);
    await uninstall(target.id, group.title_id);
    setSending(false);
    setConfirming(false);
  };
  return (
    <div className="flex flex-col items-stretch gap-1.5">
      <Button tone="danger" icon="trash" busy={running} disabled={!online || running || Boolean(reason)} onClick={() => setConfirming(true)} className="w-full">
        {running ? `${job.phase || 'Uninstalling'}…` : `Uninstall from ${target.name}`}
      </Button>
      {reason && <p className="text-xs text-zinc-500 text-center">{reason}</p>}
      {!running && job?.state === 'failed' && <p className="text-xs text-amber-400 text-center">Last attempt: {job.error}</p>}
      {confirming && (
        <Modal
          title="Uninstall game"
          onClose={() => setConfirming(false)}
          footer={<>
            <Button tone="ghost" onClick={() => setConfirming(false)}>Keep</Button>
            <Button tone="danger" icon="trash" onClick={confirm} busy={sending}>Uninstall</Button>
          </>}
        >
          <div className="space-y-3 text-sm text-zinc-300 leading-relaxed">
            <p>
              Uninstall <strong className="text-white">{group.title_name}</strong> from <strong className="text-white">{target.name}</strong>?
            </p>
            <p>The game, its update and its DLC are removed from the console. Saved data stays on the console, and you can install the game again from here.</p>
          </div>
        </Modal>
      )}
    </div>
  );
}

// What stands between this game and the target console: the wrong kind of
// console, or a Switch where DBI still has to be opened.
function ConsoleHint({ group }) {
  const { target, consoles, setTargetId } = useApp();
  const { guest } = useAuth();
  if (guest || !target) return null;
  if (!fitsConsole(target, group.platform)) {
    const others = consoles.filter((entry) => fitsConsole(entry, group.platform));
    const other = others.find((entry) => entry.status?.online) || others[0];
    const needed = group.platform === 'Switch' ? 'Nintendo Switch' : isPs4(target) ? 'PS5' : 'PlayStation';
    return (
      <Banner
        tone="blue"
        icon="info"
        action={other
          ? <Button size="sm" icon="target" onClick={() => setTargetId(other.id)} className="shrink-0">Use {other.name}</Button>
          : <Link to="/consoles?add=1" className="ps5-focus-item shrink-0 px-4 py-2 rounded bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold text-center">Add console</Link>}
      >
        This is a {needed} game, and the install target is <strong className="font-semibold">{target.name}</strong>.
      </Banner>
    );
  }
  if (isSwitch(target) && target.status?.state === 'offline') {
    return <Banner tone="amber"><strong className="font-semibold">DBI is not open on {target.name}.</strong> Choose “Run FTP server” in DBI. You can queue games now: they wait up to 10 minutes for it.</Banner>;
  }
  const waiting = group.items.filter((pkg) => pkg.copied_at && !pkg.is_current).length;
  if (isPs4(target) && waiting) {
    return <Banner tone="blue" icon="info"><strong className="font-semibold">{plural(waiting, 'package')} copied to {target.name}.</strong> To install, {PS4_INSTALL_STEP}. Then delete the copy from /data/pkg to free the space.</Banner>;
  }
  return null;
}

// DBI can't say what is on the console: installed badges come from PKG Shelf's
// own installs, and this takes a game deleted on the console off that list.
function ForgetAction({ group }) {
  const { target, forgetInstalled } = useApp();
  const [busy, setBusy] = useState(false);
  const installed = group.items.filter((pkg) => pkg.is_installed);
  if (!isSwitch(target) || !installed.length) return null;
  const forget = async () => {
    setBusy(true);
    await forgetInstalled(target.id, group.title_id);
    setBusy(false);
  };
  return (
    <div className="text-xs text-zinc-400 leading-relaxed text-center space-y-1.5">
      <p>Installed from PKG Shelf on {formatDate(Math.max(...installed.map((pkg) => pkg.installed_at)))}. Deleted it on the Switch?</p>
      <Button size="sm" onClick={forget} busy={busy}>Mark as not installed</Button>
    </div>
  );
}

function MetaRow({ label, children, mono = true }) {
  if (children === null || children === undefined || children === '' || children === false) return null;
  return (
    <div className="grid grid-cols-[7.5rem_1fr] sm:grid-cols-[10rem_1fr] gap-3 py-2 border-b border-dotted border-white/10 last:border-b-0">
      <dt className="font-dot text-[13px] uppercase text-zinc-500 pt-0.5">{label}</dt>
      <dd className={`text-sm text-zinc-100 min-w-0 break-words ${mono ? 'font-mono' : ''}`}>{children}</dd>
    </div>
  );
}

function Metadata({ group, meta }) {
  const pkg = group.primaryPkg;
  const handheld = pkg.platform === 'Switch';
  const bundled = pkg.bundled || [];
  const localized = Object.entries(pkg.localized_titles || {});
  return (
    <div className="rounded bg-ps-card border border-white/10 p-5 sm:p-6">
      <dl>
        <MetaRow label="Title" mono={false}>{pkg.title_name}</MetaRow>
        <MetaRow label="Publisher" mono={false}>{pkg.publisher}</MetaRow>
        <MetaRow label="Title ID">{pkg.title_id}</MetaRow>
        {!(handheld && pkg.content_id === pkg.title_id) && <MetaRow label="Content ID">{pkg.content_id}</MetaRow>}
        <MetaRow label="Version">{[formatVersion(pkg.app_version), handheld && !pkg.limited && pkg.content_version ? `content version ${pkg.content_version}` : ''].filter(Boolean).join(' · ')}</MetaRow>
        <MetaRow label="Type">{pkg.pkg_type}{pkg.category ? ` · category ${pkg.category}${CATEGORY_HINT[pkg.category] ? ` (${CATEGORY_HINT[pkg.category]})` : ''}` : ''}</MetaRow>
        <MetaRow label="Platform">{[PLATFORM_NAME[pkg.platform] || pkg.platform, CONTAINER_LABEL[pkg.container]].filter(Boolean).join(' · ')}</MetaRow>
        <MetaRow label="Needs system">{pkg.required_system ? `${pkg.required_system} or newer` : ''}</MetaRow>
        <MetaRow label="Installed size">{pkg.install_size ? formatBytes(pkg.install_size) : ''}</MetaRow>
        <MetaRow label="Also inside">{bundled.map((item) => `${item.pkg_type} ${item.content_id}${item.content_version ? ` (v${item.content_version})` : ''}`).join(', ')}</MetaRow>
        <MetaRow label="SDK">{handheld ? pkg.sdk_target : pkg.sdk_version ? `${pkg.sdk_target || 'unknown'} (${sdkHex(pkg.sdk_version)})` : ''}</MetaRow>
        <MetaRow label="Language">{pkg.default_language}</MetaRow>
        {localized.length > 1 && (
          <MetaRow label="Localized" mono={false}>
            <ul className="space-y-1">
              {localized.map(([lang, name]) => (
                <li key={lang} className="flex gap-3"><span className="font-mono text-xs text-zinc-500 w-14 shrink-0 pt-0.5">{lang}</span><span>{name}</span></li>
              ))}
            </ul>
          </MetaRow>
        )}
        <MetaRow label="In library">{plural(group.items.length, 'package')} · {formatBytes(group.totalSize)}</MetaRow>
        <MetaRow label="Modified">{formatDate(group.latestMtime * 1000)}</MetaRow>
      </dl>
      {meta && (
        <p className="text-[11px] text-zinc-500 mt-4 flex items-start gap-2">
          <Icon name="info" className="w-3.5 h-3.5 mt-px" />
          <span>{handheld ? (pkg.limited ? `${pkg.limited}.` : "Read from the package's own content list and control data (CNMT, NACP).") : <>Read from the package with PKG Manager's parser (pkg_parser.c, v{meta.parser.version} @ {meta.parser.commit.slice(0, 7)}).</>}</span>
        </p>
      )}
    </div>
  );
}

function FilesTable({ items }) {
  const order = { base: 0, update: 1, dlc: 2 };
  const rows = [...items].sort((a, b) => (order[a.pkg_type] ?? 3) - (order[b.pkg_type] ?? 3) || a.filename.localeCompare(b.filename));
  const tone = { base: 'blue', update: 'purple', dlc: 'emerald' };
  return (
    // relative: the box must contain its absolutely placed pieces (the sr-only
    // header) for its scrolling to clip them; otherwise phones scroll sideways.
    <div className="relative rounded bg-ps-card border border-white/10 overflow-x-auto">
      <table className="w-full text-left text-sm min-w-[640px]">
        <thead>
          <tr className="font-dot text-[13px] uppercase text-zinc-500 border-b border-white/10">
            <th className="px-4 py-3 font-black">Type</th>
            <th className="px-4 py-3 font-black">Version</th>
            <th className="px-4 py-3 font-black">Content ID</th>
            <th className="px-4 py-3 font-black text-right">Size</th>
            <th className="px-4 py-3 font-black">File</th>
            <th className="px-4 py-3 font-black"><span className="sr-only">Download</span></th>
          </tr>
        </thead>
        <tbody className="font-mono text-xs">
          {rows.map((pkg) => (
            <tr key={pkg.id} className="border-b border-dotted border-white/10 last:border-b-0 align-top">
              <td className="px-4 py-3"><Chip tone={tone[pkg.pkg_type] || 'zinc'} className="!text-[10px] !py-0.5 !px-2 uppercase">{pkg.pkg_type}</Chip></td>
              <td className="px-4 py-3 text-zinc-200 whitespace-nowrap">{formatVersion(pkg.app_version) || '—'}</td>
              <td className="px-4 py-3 text-zinc-300 whitespace-nowrap">{pkg.content_id || '—'}</td>
              <td className="px-4 py-3 text-zinc-300 text-right whitespace-nowrap">{formatBytes(pkg.file_size)}</td>
              <td className="px-4 py-3 text-zinc-400 max-w-[22rem]">
                <span className="block truncate text-zinc-200" title={pkg.filename}>{pkg.filename}</span>
                <span className="block truncate text-zinc-600" title={pkg.path}>{pkg.path}</span>
              </td>
              <td className="px-4 py-2.5 text-right"><DownloadLink pkg={pkg} size="sm" compact /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function TitleView({ id }) {
  const { ready, meta, library, eligibility, target, consoles, trophies } = useApp();
  const { guest } = useAuth();
  const { back } = useRouter();
  const actions = useInstallActions();
  const group = useMemo(
    () => groupTitles(library.packages, { eligibility: eligibility?.items || null }).groups.find((entry) => entry.id === id) || null,
    [library.packages, eligibility, id],
  );

  if (!ready) {
    return <div className="py-28 flex justify-center"><DotLoader className="text-[#0095ff]" style={{ width: '2.25rem', height: '2.25rem' }} /></div>;
  }
  if (!group) {
    return (
      <div className="max-w-3xl mx-auto">
        <EmptyState glyph="search" title="Title not found" action={<Link to="/" className="ps5-focus-item px-5 py-2.5 rounded bg-blue-600 hover:bg-blue-500 text-white text-sm font-bold">Back to library</Link>}>
          This title is no longer on the shelf. Its package files may have been moved or removed.
        </EmptyState>
      </div>
    );
  }

  const { base, updates, dlcs, others } = group;
  const baseState = base ? actions.describe(base, 'Base') : null;
  const baseDone = base && base.is_installed && (base.is_current || base.can_install === false);
  const latest = updates[0];
  const comboReady = base && latest && baseState && !baseState.disabled;
  const dlcsToAdd = dlcs.filter((pkg) => !pkg.is_dlc_installed && !actions.describe(pkg, 'DLC').disabled);
  const baseLabel = base ? ['Base', formatVersion(base.app_version) || (group.platform === 'Switch' ? '' : 'v1.00')].filter(Boolean).join(' ') : '';
  const fits = !target || fitsConsole(target, group.platform);
  const checking = fits && target && target.status?.online && !isOutdated(target) && !group.known;

  return (
    <div className="max-w-6xl mx-auto space-y-6 pb-6">
      <div className="flex items-center gap-4 border-b border-white/10 pb-4">
        <button type="button" onClick={() => back('/')} className="px-4 sm:px-5 py-2.5 rounded ps5-focus-item bg-white/5 hover:bg-white/10 border border-white/10 text-sm sm:text-base font-semibold flex items-center gap-2 text-zinc-200 shrink-0 cursor-pointer">
          <span>&larr;</span>
          <span>Back<span className="hidden sm:inline"> to Library</span></span>
        </button>
        <div className="text-sm text-zinc-400 flex items-center gap-2 min-w-0">
          <span className="shrink-0 hidden sm:inline">Library</span>
          <span className="shrink-0 text-zinc-600 hidden sm:inline">&rsaquo;</span>
          <span className="text-white font-semibold truncate">{group.title_name}</span>
        </div>
      </div>

      {/* Hero */}
      <div className="rounded bg-ps-card border border-white/10 p-5 sm:p-7 space-y-6">
        <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-6 lg:gap-8">
          <div className="flex flex-col sm:flex-row items-start sm:items-center gap-5 sm:gap-7 min-w-0 flex-1">
            <Cover icon={group.icon} title={group.title_name} eager className="w-40 sm:w-48 shrink-0">
              <PlatformBadge platform={group.platform} className="absolute top-2 right-2 z-20" />
            </Cover>
            <div className="min-w-0 flex-1">
              <h2 className="text-3xl sm:text-4xl font-black text-white leading-tight break-words">{group.title_name}</h2>
              <div className="flex items-center gap-2 mt-3 flex-wrap">
                {group.title_id && <Chip mono>{group.title_id}</Chip>}
                {group.platform !== 'Switch' && group.primaryPkg.sdk_target && <Chip tone="cyan" mono>SDK target: {group.primaryPkg.sdk_target}</Chip>}
                {group.primaryPkg.publisher && <Chip>{group.primaryPkg.publisher}</Chip>}
                <Chip mono>Total: {formatBytes(group.totalSize)}</Chip>
                {group.isBaseInstalled && <Chip tone="emerald">Base Installed{group.installedVersion ? ` (${group.installedVersion})` : ''}</Chip>}
              </div>

              {!guest && <div className="mt-4 flex items-center gap-2.5 text-xs text-zinc-400 flex-wrap">
                <span className="font-dot text-[13px] uppercase text-zinc-500">Target</span>
                {target ? (
                  <>
                    <Led tone={consoleTone(target)} pulse={checking} />
                    <span className="font-semibold text-zinc-200">{target.name}</span>
                    <span className="text-zinc-500">
                      {!fits ? 'other platform' : !target.status?.online ? (isSwitch(target) ? 'DBI is not open' : target.status?.state === 'unknown' ? 'checking…' : 'offline')
                        : isOutdated(target) ? 'PKG Manager needs an update'
                        : checking ? 'checking installed version…'
                        : group.isBaseInstalled ? (group.isEverythingInstalled ? 'everything installed' : group.hasNewContent ? 'new content available' : 'installed')
                        : 'not installed'}
                    </span>
                  </>
                ) : (
                  <Link to="/consoles?add=1" className="text-blue-300 hover:text-blue-200 underline underline-offset-2">Add a console to install</Link>
                )}
              </div>}

              {!guest && group.platform !== 'Switch' && !group.isBaseInstalled && !base && (updates.length > 0 || dlcs.length > 0) && (
                <p className="text-xs text-amber-300 mt-3 font-medium">Base package is required to install updates and DLC.</p>
              )}
            </div>
          </div>

          {/* Base action */}
          <div className="shrink-0 w-full lg:w-auto lg:min-w-[19rem] space-y-2.5">
            {guest ? (
              base ? (
                <DownloadLink pkg={base} size="lg" tone="primary" label={`Download base ${fileType(base)} (${formatBytes(base.file_size)})`} className="w-full font-bold" />
              ) : (
                <div className="px-5 py-3 rounded bg-white/5 border border-white/10 text-sm font-medium text-zinc-400 text-center">No Base Package in Library</div>
              )
            ) : !base ? (
              <div className="px-5 py-3 rounded bg-white/5 border border-white/10 text-sm font-medium text-zinc-400 text-center">No Base Package in Library</div>
            ) : baseDone ? (
              <div className="px-6 py-3 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-base font-bold flex items-center justify-center gap-2">
                <Icon name="check" className="w-5 h-5" strokeWidth={2.5} />
                <span>Base Installed</span>
              </div>
            ) : baseState.disabled && !baseState.queued ? (
              <div className="flex flex-col items-stretch gap-2.5">
                <Button size="lg" disabled className="w-full font-bold">{baseState.label}</Button>
                {(baseState.reason || base.install_disabled_reason) && (
                  <p className="text-xs text-amber-400 text-center">{baseState.reason || base.install_disabled_reason}</p>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-stretch gap-2.5">
                {latest && (
                  <Button tone="hero" size="lg" icon="download" disabled={!comboReady} onClick={() => actions.run([base, latest])} className="w-full font-bold">
                    {baseState.queued ? 'Queued' : `${base.is_installed ? 'Upgrade' : actions.verb} Base + Update (${formatBytes(base.file_size + latest.file_size)})`}
                  </Button>
                )}
                <Button tone="primary" size="lg" icon="download" disabled={baseState.disabled} onClick={() => actions.run([base])} className="w-full font-bold">
                  {baseState.disabled ? baseState.label : `${base.is_installed ? 'Upgrade' : actions.verb} ${baseLabel}${latest ? ' Only' : ''} (${formatBytes(base.file_size)})`}
                </Button>
              </div>
            )}
            {!guest && base && <DownloadLink pkg={base} size="sm" label={`Download base ${fileType(base)} (${formatBytes(base.file_size)})`} className="w-full" />}
            {!guest && (isSwitch(target) ? <ForgetAction group={group} /> : <UninstallAction group={group} />)}
          </div>
        </div>

        <ConsoleHint group={group} />
        {fits && isOutdated(target) && <Banner tone="amber">{tooOldText(target.status.version)}</Banner>}
        {fits && !isSwitch(target) && target?.status?.state === 'offline' && (
          <Banner tone="amber">
            <strong className="font-semibold">{target.name} is offline.</strong> Start {installerName(target)} on the console{consoles.length > 1 ? ', or pick another target in the header' : ''} to install from here.
          </Banner>
        )}
      </div>

      <HowLongToBeat titleId={group.title_id} titleName={group.title_name} />

      {group.bases.length > 1 && (
        <section className="space-y-3">
          <SectionHeading count={`${group.bases.length - 1} Available`} tone="blue">Other base packages</SectionHeading>
          <div className="space-y-2.5">
            {group.bases.slice(1).map((pkg) => <PackageRow key={pkg.id} pkg={pkg} noun="Base" tone="blue" title={`Base ${formatVersion(pkg.app_version)}`} actions={actions} />)}
          </div>
        </section>
      )}

      {updates.length > 0 && (
        <section className="space-y-3">
          <SectionHeading count={`${updates.length} Available`} tone="purple">Updates</SectionHeading>
          <div className="space-y-2.5">
            {updates.map((pkg) => <PackageRow key={pkg.id} pkg={pkg} noun="Update" tone="purple" title={pkg.app_version ? `Update ${formatVersion(pkg.app_version)}` : 'Package Update'} actions={actions} />)}
          </div>
        </section>
      )}

      {dlcs.length > 0 && (
        <section className="space-y-3">
          <SectionHeading
            count={`${dlcs.length} Available`}
            tone="emerald"
            action={dlcsToAdd.length > 1 ? <Button tone="emerald" size="sm" onClick={() => actions.run(dlcsToAdd)} className="font-bold">{actions.verb} all DLCs ({dlcsToAdd.length})</Button> : null}
          >
            Downloadable content
          </SectionHeading>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 sm:gap-5">
            {dlcs.map((pkg) => <DlcCard key={pkg.id} pkg={pkg} actions={actions} icon={group.platform === 'Switch' ? group.icon : null} />)}
          </div>
        </section>
      )}

      {others.length > 0 && (
        <section className="space-y-3">
          <SectionHeading count={others.length} tone="zinc">Other packages</SectionHeading>
          <div className="space-y-2.5">
            {others.map((pkg) => <PackageRow key={pkg.id} pkg={pkg} noun="PKG" tone="zinc" title={pkg.title_name || pkg.filename} actions={actions} />)}
          </div>
        </section>
      )}

      {group.platform !== 'Switch' && <TitleTrophies setId={setIdForTitle(trophies, group.title_id, target?.id)} />}

      <section className="space-y-3">
        <SectionHeading tone="zinc">Metadata</SectionHeading>
        <Metadata group={group} meta={meta} />
      </section>

      <section className="space-y-3">
        <SectionHeading count={group.items.length} tone="zinc">Package files</SectionHeading>
        <FilesTable items={group.items} />
      </section>
    </div>
  );
}
