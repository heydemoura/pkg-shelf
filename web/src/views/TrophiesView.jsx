// Trophy collection: every trophy set a console user has, with progress.
import React, { useMemo } from 'react';
import { useApp } from '../lib/store.jsx';
import { Link, useRouter, titlePath } from '../lib/router.jsx';
import { iconUrl, trophyIconUrl } from '../lib/api.js';
import { isPs5, plural, timeAgo } from '../lib/format.js';
import { GRADE_COLOR, autoSyncLabel, summarize, useFreshTrophies, useTrophyView } from '../lib/trophies.js';
import { DotGlyph, DotLoader, Led } from '../components/dot.jsx';
import { Banner, Chip, EmptyState, Icon } from '../components/ui.jsx';
import { SetProgress, SyncButton, TrophyList, UserPicker } from '../components/trophies.jsx';

function Readout({ label, value, color }) {
  return (
    <div className="flex flex-col">
      <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-zinc-500">{label}</span>
      <span className="font-dot text-2xl leading-tight whitespace-nowrap" style={{ color: color || '#fff' }}>{value}</span>
    </div>
  );
}

// The library title (and its cover) for each trophy set, through the console's title map.
function useSetTitles(entry) {
  const { library } = useApp();
  return useMemo(() => {
    const byTitle = new Map();
    for (const pkg of library.packages) {
      const id = (pkg.title_id || '').toUpperCase();
      if (!byTitle.has(id) || pkg.pkg_type === 'base') byTitle.set(id, pkg);
    }
    const result = new Map();
    for (const [titleId, setId] of Object.entries(entry?.titles || {})) {
      if (!setId || result.has(setId)) continue;
      result.set(setId, { titleId, pkg: byTitle.get(titleId) || null });
    }
    return result;
  }, [library.packages, entry]);
}

function SetCover({ set, link }) {
  const src = link?.pkg?.icon ? iconUrl(link.pkg.icon) : trophyIconUrl(set.icon);
  return (
    <div className="relative w-20 sm:w-24 aspect-square shrink-0 rounded overflow-hidden border border-white/10 bg-black/50">
      {src && <img src={src} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" />}
    </div>
  );
}

function SetDetail({ setId, view, links }) {
  const set = view.sets[setId];
  const { back } = useRouter();
  if (!set) {
    return <EmptyState glyph="search" title="Trophy set not found" action={<Link to="/trophies" className="ps5-focus-item px-5 py-2.5 rounded bg-blue-600 hover:bg-blue-500 text-white text-sm font-bold">All trophies</Link>}>This set has not been synced from a console.</EmptyState>;
  }
  const link = links.get(setId);
  const earned = view.progress[setId]?.earned || {};
  return (
    <div className="max-w-6xl mx-auto space-y-6">
      <div className="flex items-center gap-4 border-b border-white/10 pb-4">
        <button type="button" onClick={() => back('/trophies')} className="px-4 py-2.5 rounded ps5-focus-item bg-white/5 hover:bg-white/10 border border-white/10 text-sm font-semibold flex items-center gap-2 text-zinc-200 cursor-pointer">
          <span>&larr;</span><span>Trophies</span>
        </button>
        <span className="text-white font-semibold truncate">{set.name}</span>
      </div>
      <div className="rounded bg-ps-card border border-white/10 p-5 sm:p-6 flex flex-col sm:flex-row gap-5 sm:items-center">
        <SetCover set={set} link={link} />
        <div className="min-w-0 flex-1 space-y-3">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-2xl sm:text-3xl font-black text-white">{set.name}</h2>
            {set.platforms.map((platform) => <Chip key={platform} mono className="!text-[10px] !py-0.5 !px-2">{platform}</Chip>)}
          </div>
          <SetProgress set={set} earned={earned} large />
          <div className="flex items-center gap-3 flex-wrap text-xs">
            <UserPicker view={view} />
            {link?.pkg && <Link to={titlePath(link.titleId)} className="text-blue-300 hover:text-blue-200 underline underline-offset-2">Open in library</Link>}
            <span className="font-mono text-zinc-500">{set.setId}</span>
          </div>
        </div>
      </div>
      <TrophyList set={set} earned={earned} />
    </div>
  );
}

export default function TrophiesView({ setId }) {
  const { ready, consoles: registered, trophies, settings } = useApp();
  const consoles = registered.filter(isPs5); // a Switch has no trophies and a PS4 keeps them encrypted
  const view = useTrophyView();
  const links = useSetTitles(view.entry);
  const console_ = consoles.find((entry) => entry.id === view.consoleId);
  const auto = autoSyncLabel(settings?.trophySyncMinutes);
  useFreshTrophies(view.consoleId);

  const rows = useMemo(() => Object.keys(view.progress)
    .filter((id) => view.sets[id])
    .map((id) => ({ set: view.sets[id], earned: view.progress[id].earned, modified: view.progress[id].modified }))
    .sort((a, b) => b.modified - a.modified), [view]);
  const totals = useMemo(() => {
    let earned = 0;
    let platinum = 0;
    for (const row of rows) {
      const summary = summarize(row.set, row.earned);
      earned += summary.earned;
      if (summary.platinum) platinum++;
    }
    return { earned, platinum };
  }, [rows]);
  const ps4 = Object.entries(view.entry?.titles || {}).filter(([titleId, id]) => id && titleId.startsWith('CUSA') && !trophies.sets[id]);

  if (!ready) return <div className="py-28 flex justify-center"><DotLoader className="text-[#0095ff]" style={{ width: '2.25rem', height: '2.25rem' }} /></div>;
  if (setId) return <SetDetail setId={setId} view={view} links={links} />;

  if (!consoles.length) {
    return (
      <div className="max-w-3xl mx-auto pt-4">
        <EmptyState glyph="trophies" title="No consoles yet" action={<Link to="/consoles?add=1" className="ps5-focus-item px-5 py-2.5 rounded bg-blue-600 hover:bg-blue-500 text-white text-sm font-bold">Add console</Link>}>
          Trophies are read from a PlayStation. Add yours first.
        </EmptyState>
      </div>
    );
  }

  const status = view.entry || {};
  return (
    <div className="space-y-6">
      <div className="flex flex-col xl:flex-row xl:items-end justify-between gap-4 border-b border-white/10 pb-5">
        <div className="flex flex-col sm:flex-row sm:items-end gap-4 sm:gap-8">
          <h2 className="font-dot text-3xl sm:text-4xl uppercase text-white leading-none">Trophies</h2>
          <div className="flex items-end gap-6 sm:gap-7">
            <Readout label="Games" value={rows.length} />
            <Readout label="Earned" value={totals.earned} />
            <Readout label="Platinum" value={totals.platinum} color={GRADE_COLOR.platinum} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <UserPicker view={view} />
          <span className="flex items-center gap-2 text-xs text-zinc-400">
            <Led tone={console_?.status?.online ? 'online' : 'offline'} />
            {console_?.name}{status.syncedAt ? ` · synced ${timeAgo(status.syncedAt)}` : ''}{auto ? ` · ${auto}` : ''}
          </span>
          {view.consoleId && <SyncButton consoleId={view.consoleId} />}
        </div>
      </div>

      {status.error && !status.syncing && (
        <Banner tone="amber"><strong className="font-semibold">Last sync failed:</strong> {status.error}</Banner>
      )}
      {!status.error && !status.syncing && status.skipped?.length > 0 && (
        <Banner tone="amber">
          {plural(status.skipped.length, 'file')} could not be read in the last sync and will be read again in the next one: <span className="font-mono text-xs break-all">{status.skipped.map((entry) => entry.file).join(', ')}</span>
        </Banner>
      )}
      {ps4.length > 0 && (
        <Banner tone="blue" icon="info">
          {plural(ps4.length, 'PS4 game')} on {console_?.name || 'this console'} {ps4.length === 1 ? 'has' : 'have'} trophies too, but PS4 trophy data is stored encrypted on the console and can't be read yet.
        </Banner>
      )}

      {!status.syncedAt ? (
        status.syncing ? (
          <div className="py-24 flex flex-col items-center gap-4 text-zinc-400">
            <DotLoader className="text-[#0095ff]" style={{ width: '2.25rem', height: '2.25rem' }} />
            <span className="font-dot text-sm uppercase">{status.phase}{status.total ? ` ${status.done}/${status.total}` : ''}</span>
          </div>
        ) : (
          <EmptyState glyph="trophies" title="No trophies synced yet" action={view.consoleId && <SyncButton consoleId={view.consoleId} size="md" className="!bg-blue-600 hover:!bg-blue-500 !border-blue-400/30" />}>
            PKG Shelf reads trophies from {console_?.name || 'the console'} through its FTP server. Load <span className="font-mono text-zinc-300">ftpsrv</span> on the console (port 2121), then sync.{auto ? ' After that, trophies sync on their own.' : ''}
          </EmptyState>
        )
      ) : rows.length === 0 ? (
        <EmptyState glyph="trophies" title="No trophy sets yet">{view.user?.name || 'This user'} has not started a PS5 game with trophies on {console_?.name}.</EmptyState>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {rows.map(({ set, earned, modified }) => (
            <Link key={set.setId} to={`/trophies/${set.setId}`} className="ps5-focus-item rounded bg-ps-card hover:bg-ps-card-hover border border-white/10 hover:border-white/20 p-4 flex gap-4 items-center">
              <SetCover set={set} link={links.get(set.setId)} />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-sm sm:text-base font-bold text-white truncate">{set.name}</h3>
                  <span className="font-mono text-[11px] text-zinc-500 whitespace-nowrap">{modified ? timeAgo(modified) : ''}</span>
                </div>
                <SetProgress set={set} earned={earned} />
              </div>
              <Icon name="chevronRight" className="w-4 h-4 text-zinc-600 shrink-0" />
            </Link>
          ))}
        </div>
      )}
      <p className="text-[11px] text-zinc-600 flex items-center gap-2"><DotGlyph name="trophies" cell={1.6} color="#52525b" /> Read from the console's own trophy files over FTP. Nothing is sent anywhere.</p>
    </div>
  );
}
