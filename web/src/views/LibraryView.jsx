// The shelf: every title in the library as a square cover, with badges that
// compare it against the target console. Layout follows PKG Manager's package grid.
import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../lib/store.jsx';
import { useAuth } from '../lib/auth.jsx';
import { Link, titlePath } from '../lib/router.jsx';
import { groupTitles, PENDING_STATES } from '../lib/titles.js';
import { formatBytes, plural, installerName, isOutdated, isSwitch, tooOldText } from '../lib/format.js';
import { DotLoader, DotMeter, Led } from '../components/dot.jsx';
import { Banner, Button, Cover, EmptyState, Icon, PlatformBadge } from '../components/ui.jsx';

const SORTS = [
  ['name-asc', 'Title (A-Z)'], ['name-desc', 'Title (Z-A)'], ['date-desc', 'Date (Newest)'],
  ['date-asc', 'Date (Oldest)'], ['size-desc', 'Size (Largest)'], ['size-asc', 'Size (Smallest)'],
];
const STATUSES = [['all', 'Everything'], ['missing', 'Not installed'], ['installed', 'Installed'], ['new', 'New content']];
const PLATFORMS = [['all', 'All'], ['PS5', 'PS5'], ['PS4', 'PS4'], ['Switch', 'Switch']];
const PAGE = 90;

function usePersisted(key, initial) {
  const [value, setValue] = useState(() => localStorage.getItem(key) || initial);
  useEffect(() => { localStorage.setItem(key, value); }, [key, value]);
  return [value, setValue];
}

function Readout({ label, value }) {
  return (
    <div className="flex flex-col">
      <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-zinc-500">{label}</span>
      <span className="font-dot text-2xl text-white leading-tight whitespace-nowrap">{value}</span>
    </div>
  );
}

function GameCard({ group, job, eager }) {
  const installing = job && job.state !== 'queued';
  const percent = Math.floor(Number(job?.progress) || 0);
  return (
    <Link
      to={titlePath(group.id)}
      className={`w-full group block text-left rounded ps5-focus-item p-2.5 border transition-colors ${
        group.isEverythingInstalled && !job ? 'card-darked-out' : 'bg-ps-card hover:bg-ps-card-hover border-white/10 hover:border-white/20'
      }`}
    >
      <Cover icon={group.icon} title={group.title_name} eager={eager}>
        {job ? (
          <span className="absolute top-2 left-2 z-20 pl-1.5 pr-2 py-0.5 rounded bg-blue-600/95 text-[10px] font-bold text-white border border-blue-300/40 flex items-center gap-1.5">
            <Led tone="#ffffff" pulse />
            {installing ? (job.state === 'installing' ? <><span className="hidden sm:inline">{job.copy ? 'COPYING' : 'INSTALLING'}</span>{percent}%</> : 'PREPARING') : 'QUEUED'}
          </span>
        ) : group.isBaseInstalled ? (
          <span className="absolute top-2 left-2 z-20 px-2 py-0.5 rounded bg-emerald-600/90 text-[10px] font-bold text-white border border-emerald-400/30">INSTALLED</span>
        ) : null}

        <PlatformBadge platform={group.platform} className="absolute top-2 right-2 z-20 pointer-events-none" />

        <div className="absolute bottom-2 right-2 z-20 flex flex-col items-end space-y-1 pointer-events-none">
          {group.base && (
            <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${group.known && group.hasNewBase ? 'bg-blue-600 text-white border-blue-400/60' : 'bg-blue-950/80 text-blue-300 border-blue-800/40'}`}>base</span>
          )}
          {group.updates.length > 0 && (
            <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${group.hasNewUpdate ? 'bg-purple-600 text-white border-purple-300 font-bold' : 'bg-purple-950/80 text-purple-300/90 border-purple-800/40 font-medium'}`}>
              {group.hasNewUpdate ? 'NEW: ' : ''}update{group.latestUpdateVersion ? ` ${group.latestUpdateVersion}` : ''}
            </span>
          )}
          {group.dlcs.length > 0 && (
            <span className={`text-[10px] px-1.5 py-0.5 rounded border ${group.hasNewDlc ? 'bg-emerald-600 text-white border-emerald-300 font-bold' : 'bg-emerald-950/80 text-emerald-300/90 border-emerald-800/40 font-medium'}`}>
              {group.hasNewDlc ? 'NEW: ' : ''}{plural(group.dlcs.length, 'DLC')}
            </span>
          )}
        </div>
      </Cover>

      <h3 className="text-sm font-bold text-white truncate mt-2 w-full" title={group.title_name}>{group.title_name}</h3>
      <div className="text-xs text-zinc-400 font-mono flex items-center justify-between gap-2 mt-0.5 w-full">
        <span className="truncate">{group.title_id || 'PKG'}</span>
        <span className="text-zinc-500 whitespace-nowrap">{formatBytes(group.totalSize)}</span>
      </div>
    </Link>
  );
}

function ScanPanel({ scan }) {
  const parsing = scan.phase === 'parsing' && scan.total > 0;
  return (
    <div className="p-3.5 rounded border border-blue-500/30 bg-blue-500/10 flex items-center gap-4">
      <DotLoader className="text-[#0095ff] shrink-0" />
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline justify-between gap-3">
          <span className="font-dot text-sm uppercase text-blue-100 whitespace-nowrap">
            {parsing ? `Reading packages ${scan.done}/${scan.total}` : `Scanning folders${scan.total ? ` · ${scan.total} found` : ''}`}
          </span>
          <span className="font-mono text-[11px] text-blue-200/70 truncate">{scan.current}</span>
        </div>
        <DotMeter value={parsing ? (scan.done / scan.total) * 100 : null} pitch={6} className="mt-2" label="Library scan progress" active />
      </div>
    </div>
  );
}

export default function LibraryView() {
  const { ready, library, settings, target, consoles, eligibility, pendingInstalls, rescan, refreshConsole } = useApp();
  // Guests can't read the settings or scan; the library's own folder list tells whether there are folders.
  const { guest } = useAuth();
  const hasFolders = guest ? library.roots.length > 0 || library.packages.length > 0 : settings.libraryPaths.length > 0;
  const [query, setQuery] = useState('');
  const [platform, setPlatform] = usePersisted('pkgshelf.platform', 'all');
  const [sortBy, setSortBy] = usePersisted('pkgshelf.sort', 'name-asc');
  const [status, setStatus] = useState('all');
  const [limit, setLimit] = useState(PAGE);

  const items = eligibility?.items || null;
  const effectiveStatus = items ? status : 'all';
  const { groups, total } = useMemo(
    () => groupTitles(library.packages, { eligibility: items, query, platform, status: effectiveStatus, sortBy }),
    [library.packages, items, query, platform, effectiveStatus, sortBy],
  );
  useEffect(() => { setLimit(PAGE); }, [query, platform, effectiveStatus, sortBy]);

  // The busiest pending job per title on the target console (or any console when none is selected).
  const jobsByTitle = useMemo(() => {
    const map = new Map();
    for (const job of pendingInstalls) {
      if (target && job.consoleId !== target.id) continue;
      const key = (job.title_id || '').toUpperCase() || job.title_name;
      const current = map.get(key);
      if (!current || (current.state === 'queued' && job.state !== 'queued')) map.set(key, job);
    }
    return map;
  }, [pendingInstalls, target]);

  const totalBytes = useMemo(() => library.packages.reduce((sum, pkg) => sum + (Number(pkg.file_size) || 0), 0), [library.packages]);
  const scanning = library.scan.scanning;
  const filtered = Boolean(query.trim()) || platform !== 'all' || effectiveStatus !== 'all';
  const platforms = useMemo(() => new Set(library.packages.map((pkg) => pkg.platform).filter(Boolean)), [library.packages]);

  if (!ready) {
    return (
      <div className="py-28 flex flex-col items-center gap-4 text-zinc-400">
        <DotLoader className="text-[#0095ff]" style={{ width: '2.25rem', height: '2.25rem' }} />
        <span className="font-dot text-sm uppercase">Loading library</span>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-col xl:flex-row xl:items-end justify-between gap-4 border-b border-white/10 pb-5">
        <div className="flex flex-col sm:flex-row sm:items-end gap-4 sm:gap-8">
          <h2 className="font-dot text-3xl sm:text-4xl uppercase text-white leading-none">Library</h2>
          <div className="flex items-end gap-6 sm:gap-7">
            <Readout label="Titles" value={total} />
            <Readout label="Packages" value={library.packages.length} />
            <Readout label="Size" value={formatBytes(totalBytes)} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center bg-ps-field border border-white/10 rounded px-3.5 py-2 w-full sm:w-64 xl:w-48 2xl:w-64 focus-within:border-white/30">
            <Icon name="search" className="w-4 h-4 text-zinc-500 mr-2.5" />
            <input
              type="search"
              placeholder="Search titles..."
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="bg-transparent border-none outline-none text-sm text-white placeholder-zinc-500 w-full [&::-webkit-search-cancel-button]:hidden"
              aria-label="Search titles"
            />
            {query && (
              <button type="button" onClick={() => setQuery('')} aria-label="Clear search" className="text-zinc-500 hover:text-white cursor-pointer"><Icon name="close" className="w-3.5 h-3.5" /></button>
            )}
          </div>

          <div className="flex items-center bg-ps-field border border-white/10 rounded p-0.5" role="group" aria-label="Platform">
            {PLATFORMS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setPlatform(value)}
                aria-pressed={platform === value}
                disabled={value !== 'all' && !platforms.has(value) && platform !== value}
                className={`px-3 py-1.5 rounded text-xs font-bold uppercase cursor-pointer disabled:opacity-30 disabled:cursor-default ${platform === value ? 'bg-white text-black' : 'text-zinc-400 hover:text-white'}`}
              >
                {label}
              </button>
            ))}
          </div>

          {items && (
            <label className="flex items-center gap-2 bg-ps-field border border-white/10 rounded px-3 py-2">
              <Led tone={target?.status?.online ? 'online' : 'offline'} />
              <select value={status} onChange={(event) => setStatus(event.target.value)} className="bg-transparent text-xs text-white focus:outline-none cursor-pointer" aria-label="Filter by install state">
                {STATUSES.map(([value, label]) => <option key={value} value={value} className="bg-ps-field">{label}</option>)}
              </select>
            </label>
          )}

          <label className="flex items-center gap-2 bg-ps-field border border-white/10 rounded px-3 py-2">
            <Icon name="sort" className="w-4 h-4 text-zinc-400" />
            <span className="text-xs text-zinc-400 font-medium">Sort:</span>
            <select value={sortBy} onChange={(event) => setSortBy(event.target.value)} className="bg-transparent text-xs text-white focus:outline-none cursor-pointer" aria-label="Sort titles">
              {SORTS.map(([value, label]) => <option key={value} value={value} className="bg-ps-field">{label}</option>)}
            </select>
          </label>

          {!guest && (
            <Button size="sm" onClick={rescan} disabled={scanning} className="!py-2">
              <Icon name="refresh" className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
              {scanning ? 'Scanning...' : 'Rescan'}
            </Button>
          )}
        </div>
      </div>

      {scanning && <ScanPanel scan={library.scan} />}

      {!guest && !consoles.length && library.packages.length > 0 && (
        <Banner tone="blue" icon="info" action={<Link to="/consoles?add=1" className="ps5-focus-item shrink-0 px-4 py-2 rounded bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold text-center">Add console</Link>}>
          Register a PS5 running PKG Manager, a PS4 running GoldHEN or a Switch running DBI to install packages from here.
        </Banner>
      )}
      {isOutdated(target) && library.packages.length > 0 && (
        <Banner tone="amber"><strong className="font-semibold">{target.name}:</strong> {tooOldText(target.status.version)}</Banner>
      )}
      {target && target.status?.state === 'offline' && library.packages.length > 0 && (
        <Banner tone="amber" action={<Button size="sm" onClick={() => refreshConsole(target.id)} icon="refresh">Retry</Button>}>
          <strong className="font-semibold">{target.name} is offline.</strong> {isSwitch(target)
            ? <>Open DBI on it and choose “Run FTP server”. Games you queue before that wait for it.</>
            : <>Installed badges and installs are unavailable until {installerName(target)} is running on it.</>}
        </Banner>
      )}

      {!hasFolders ? (
        <EmptyState glyph="folder" title="No library folders" action={!guest && <Link to="/settings" className="ps5-focus-item px-5 py-2.5 rounded bg-blue-600 hover:bg-blue-500 text-white text-sm font-bold">Add a folder</Link>}>
          Point PKG Shelf at the folders that hold your PlayStation (<span className="font-mono text-zinc-300">.pkg</span>) and Nintendo Switch (<span className="font-mono text-zinc-300">.nsp .nsz .xci .xcz</span>) games. Sub-folders are scanned too.
        </EmptyState>
      ) : library.packages.length === 0 ? (
        scanning ? (
          <div className="py-24 flex flex-col items-center gap-4 text-zinc-400">
            <DotLoader className="text-[#0095ff]" style={{ width: '2.25rem', height: '2.25rem' }} />
            <span className="font-dot text-sm uppercase">Looking for packages</span>
          </div>
        ) : (
          <EmptyState
            glyph="library"
            title="Shelf is empty"
            action={!guest && <>
              <Button tone="primary" icon="refresh" onClick={rescan}>Rescan</Button>
              <Link to="/settings" className="ps5-focus-item px-4 py-2.5 rounded bg-white/10 hover:bg-white/15 border border-white/10 text-sm font-semibold">Library folders</Link>
            </>}
          >
            No PlayStation or Switch packages were found in {plural(guest ? library.roots.length : settings.libraryPaths.length, 'library folder')}.
          </EmptyState>
        )
      ) : groups.length === 0 ? (
        <EmptyState glyph="search" title="No matching titles" action={filtered && <Button onClick={() => { setQuery(''); setPlatform('all'); setStatus('all'); }}>Clear filters</Button>}>
          Nothing on the shelf matches {query.trim() ? <>“<span className="text-zinc-200">{query.trim()}</span>”</> : 'these filters'}.
        </EmptyState>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 2xl:grid-cols-6 gap-3 sm:gap-5">
            {groups.slice(0, limit).map((group, index) => (
              <GameCard key={group.id} group={group} eager={index < 12} job={jobsByTitle.get((group.title_id || '').toUpperCase() || group.title_name)} />
            ))}
          </div>
          {groups.length > limit && (
            <div className="flex justify-center pt-2">
              <Button onClick={() => setLimit((value) => value + PAGE)}>Show more ({groups.length - limit})</Button>
            </div>
          )}
          {filtered && <p className="text-center text-xs text-zinc-500 font-mono">{plural(groups.length, 'title')} of {total}</p>}
        </>
      )}
    </div>
  );
}
