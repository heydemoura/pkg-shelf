// Trophy pieces: grade counts, the trophy list and the section shown on title pages.
import React from 'react';
import { useApp } from '../lib/store.jsx';
import { trophyIconUrl } from '../lib/api.js';
import { formatDate, plural, timeAgo } from '../lib/format.js';
import { GRADES, GRADE_COLOR, summarize, useFreshTrophies, useTrophyView } from '../lib/trophies.js';
import { DotGlyph, DotMeter, Led, SectionHeading } from './dot.jsx';
import { Button, Chip, Icon } from './ui.jsx';

export function GradeCounts({ summary, size = 'md' }) {
  return (
    <div className={`flex items-center ${size === 'sm' ? 'gap-3' : 'gap-4 sm:gap-5'}`}>
      {GRADES.map((grade) => {
        const { earned, total } = summary.byGrade[grade];
        if (!total) return null;
        return (
          <span key={grade} className={`flex items-center gap-1.5 ${earned ? '' : 'opacity-60'}`} title={`${grade}: ${earned} of ${total}`}>
            <DotGlyph name="trophies" cell={size === 'sm' ? 2 : 2.6} color={GRADE_COLOR[grade]} glow={earned > 0} />
            <span className={`font-mono ${size === 'sm' ? 'text-[11px]' : 'text-xs'} text-zinc-300`}>{earned}<span className="text-zinc-600">/{total}</span></span>
          </span>
        );
      })}
    </div>
  );
}

export function UserPicker({ view }) {
  if (view.users.length < 2) return view.user ? <Chip mono>{view.user.name}</Chip> : null;
  return (
    <label className="flex items-center gap-2 bg-ps-field border border-white/10 rounded px-3 py-2">
      <span className="text-xs text-zinc-400 font-medium">User:</span>
      <select value={view.userId} onChange={(event) => view.setUser(event.target.value)} className="bg-transparent text-xs text-white focus:outline-none cursor-pointer" aria-label="Console user">
        {view.users.map((user) => <option key={user.id} value={user.id} className="bg-ps-field">{user.name}</option>)}
      </select>
    </label>
  );
}

function TrophyRow({ trophy, earnedAt }) {
  const earned = earnedAt !== undefined;
  const secret = trophy.hidden && !earned;
  return (
    <div className={`flex items-center gap-4 p-3 sm:p-3.5 rounded border ${earned ? 'bg-ps-card border-white/15' : 'bg-ps-card/60 border-white/10'}`}>
      <div className="relative w-14 h-14 shrink-0 rounded overflow-hidden border border-white/10 bg-black/50 dot-grid flex items-center justify-center">
        {secret ? (
          <span className="font-dot text-2xl text-zinc-500">?</span>
        ) : trophy.icon ? (
          <img src={trophyIconUrl(trophy.icon)} alt="" loading="lazy" className={`absolute inset-0 w-full h-full object-cover ${earned ? '' : 'grayscale opacity-50'}`} />
        ) : null}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`text-sm font-bold truncate ${earned ? 'text-white' : 'text-zinc-300'}`}>{secret ? 'Hidden trophy' : trophy.name}</span>
        </div>
        <p className="text-xs text-zinc-400 mt-0.5 leading-snug">{secret ? 'Keep playing to reveal it.' : trophy.detail}</p>
      </div>
      <div className="shrink-0 flex flex-col items-end gap-1.5 text-right">
        <span className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider" style={{ color: GRADE_COLOR[trophy.grade] }}>
          <DotGlyph name="trophies" cell={1.8} color={GRADE_COLOR[trophy.grade]} />
          {trophy.grade}
        </span>
        <span className={`font-mono text-[11px] ${earned ? 'text-emerald-300' : 'text-zinc-600'}`}>{earned ? (earnedAt ? formatDate(earnedAt) : 'Earned') : 'Not earned'}</span>
      </div>
    </div>
  );
}

export function TrophyList({ set, earned }) {
  const order = { platinum: 0, gold: 1, silver: 2, bronze: 3 };
  const trophies = [...set.trophies].sort((a, b) => {
    const ea = earned[a.id] !== undefined;
    const eb = earned[b.id] !== undefined;
    if (ea !== eb) return ea ? -1 : 1;
    return a.id - b.id || order[a.grade] - order[b.grade];
  });
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
      {trophies.map((trophy) => <TrophyRow key={trophy.id} trophy={trophy} earnedAt={earned[trophy.id]} />)}
    </div>
  );
}

export function SetProgress({ set, earned, large = false }) {
  const summary = summarize(set, earned);
  return (
    <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-6">
      <div className="flex items-baseline gap-3 shrink-0">
        <span className={`font-dot text-white leading-none ${large ? 'text-4xl' : 'text-2xl'}`}>{summary.percent}<span className="text-[0.55em] text-zinc-400">%</span></span>
        <span className="font-mono text-xs text-zinc-400">{summary.earned}/{summary.total}</span>
      </div>
      <div className="flex-1 min-w-0"><DotMeter value={summary.percent} pitch={large ? 8 : 6} rows={large ? 2 : 1} color={summary.platinum ? GRADE_COLOR.platinum : '#0095ff'} label={`${set.name} trophy progress`} /></div>
      <GradeCounts summary={summary} size={large ? 'md' : 'sm'} />
    </div>
  );
}

// "Trophies" section of a title page.
export function TitleTrophies({ setId }) {
  const { trophies } = useApp();
  const view = useTrophyView();
  useFreshTrophies(setId ? view.consoleId : '');
  const set = trophies.sets[setId];
  if (!setId) return null;
  if (!set) {
    return (
      <section className="space-y-3">
        <SectionHeading tone="zinc">Trophies</SectionHeading>
        <div className="rounded bg-ps-card border border-white/10 p-5 text-sm text-zinc-400 flex items-start gap-3">
          <Icon name="info" className="w-4 h-4 mt-0.5" />
          <span>This game's trophy set is <span className="font-mono text-zinc-300">{setId}</span>. PS4 trophy data is stored encrypted on the console, so PKG Shelf can't read its trophies yet.</span>
        </div>
      </section>
    );
  }
  const earned = view.progress[setId]?.earned || {};
  const played = Boolean(view.progress[setId]);
  return (
    <section className="space-y-3">
      <SectionHeading count={`${summarize(set, earned).earned}/${set.trophies.length}`} tone="amber" action={<UserPicker view={view} />}>Trophies</SectionHeading>
      <div className="rounded bg-ps-card border border-white/10 p-5 space-y-3">
        <SetProgress set={set} earned={earned} large />
        <p className="text-[11px] text-zinc-500 flex items-center gap-2">
          <Led tone={played ? 'online' : 'offline'} />
          {played ? `${view.user?.name || 'This user'} has started this game` : `${view.user?.name || 'This user'} hasn't started this game`}
          {view.entry?.syncedAt ? ` · synced ${timeAgo(view.entry.syncedAt)}` : ''}
          {` · ${plural(set.trophies.length, 'trophy', 'trophies')} · set ${set.setId}`}
        </p>
      </div>
      <TrophyList set={set} earned={earned} />
    </section>
  );
}

export function SyncButton({ consoleId, size = 'sm', className = '' }) {
  const { trophies, syncTrophies, consoles } = useApp();
  const status = trophies.consoles[consoleId];
  const online = consoles.find((entry) => entry.id === consoleId)?.status?.online;
  return (
    <Button size={size} onClick={() => syncTrophies(consoleId)} busy={status?.syncing} disabled={!online && !status?.syncing} className={className}>
      <Icon name="refresh" className={`w-3.5 h-3.5 ${status?.syncing ? 'animate-spin' : ''}`} />
      {status?.syncing ? `${status.phase || 'Syncing'}${status.total ? ` ${status.done}/${status.total}` : '…'}` : 'Sync trophies'}
    </Button>
  );
}
