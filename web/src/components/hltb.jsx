// How long a game takes to beat, from HowLongToBeat (looked up and cached by
// the server, see server/hltb). Admins can look a title up again, or pick the
// right game when PKG Shelf matched the wrong one.
import React, { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { useApp } from '../lib/store.jsx';
import { useAuth } from '../lib/auth.jsx';
import { timeAgo } from '../lib/format.js';
import { DotLoader, DotMeter, SectionHeading } from './dot.jsx';
import { Button, Chip, Icon, IconButton, Modal, inputClass } from './ui.jsx';

export const HLTB_KINDS = [
  { key: 'main', label: 'Main Story', short: 'Main', color: '#0095ff' },
  { key: 'plus', label: 'Main + Extras', short: 'Extras', color: '#a855f7' },
  { key: 'full', label: 'Completionist', short: '100%', color: '#f59e0b' },
];

// Seconds as HowLongToBeat shows them: to the half hour, minutes under an hour.
export function hoursOf(seconds) {
  if (!seconds) return null;
  if (seconds < 3600) return { value: String(Math.max(1, Math.round(seconds / 60))), unit: 'min' };
  const halves = Math.round(seconds / 1800);
  return { value: `${Math.floor(halves / 2)}${halves % 2 ? '½' : ''}`, unit: halves === 2 ? 'hour' : 'hours' };
}

export function shortHours(seconds) {
  const hours = hoursOf(seconds);
  return hours ? `${hours.value}${hours.unit === 'min' ? ' min' : 'h'}` : '—';
}

const timed = (game) => Boolean(game && (game.main || game.plus || game.full));

// One time. Phones get a row each (label and time side by side), wider
// screens a column each.
function Stat({ kind, seconds, count, max }) {
  const hours = hoursOf(seconds);
  return (
    <div className="px-4 py-3.5 sm:p-5 min-w-0">
      <div className="flex items-baseline justify-between gap-3 sm:block">
        <div className="font-dot text-[13px] uppercase text-zinc-500 leading-tight">{kind.label}</div>
        <div className="sm:mt-2 flex items-baseline gap-1.5 shrink-0">
          {hours ? (
            <>
              <span className="text-2xl sm:text-4xl font-black text-white tabular-nums leading-none">{hours.value}</span>
              <span className="text-xs sm:text-sm font-semibold text-zinc-400">{hours.unit}</span>
            </>
          ) : (
            <span className="text-2xl sm:text-4xl font-black text-zinc-600 leading-none">—</span>
          )}
        </div>
      </div>
      <DotMeter value={seconds && max ? (seconds / max) * 100 : 0} color={kind.color} pitch={6} className="mt-2.5 sm:mt-3" label={`${kind.label}: ${hours ? `${hours.value} ${hours.unit}` : 'no data'}`} />
      <div className="text-[11px] text-zinc-500 mt-1.5 truncate">{count > 0 ? `${count.toLocaleString()} ${count === 1 ? 'player' : 'players'}` : 'No times yet'}</div>
    </div>
  );
}

// Lets an admin pick the game by hand: from what the search found, or from a
// search of their own.
function GamePicker({ titleId, titleName, entry, onClose }) {
  const { putHltb, toast } = useApp();
  const [candidates, setCandidates] = useState(null);
  const [text, setText] = useState(titleName || '');
  const [busy, setBusy] = useState('');

  useEffect(() => {
    let current = true;
    api.hltbTitle(titleId).then((view) => { if (current) setCandidates(view.candidates || []); }).catch(() => { if (current) setCandidates([]); });
    return () => { current = false; };
  }, [titleId]);

  const search = async (event) => {
    event.preventDefault();
    setBusy('search');
    try {
      setCandidates(await api.searchHltb(titleId, text));
    } catch (error) {
      toast(error.message, 'error');
    }
    setBusy('');
  };

  const choose = async (gameId) => {
    setBusy(String(gameId));
    try {
      putHltb(titleId, await api.chooseHltb(titleId, gameId), { force: true });
      onClose();
    } catch (error) {
      toast(error.message, 'error');
      setBusy('');
    }
  };

  return (
    <Modal
      title="Pick the game"
      wide
      onClose={onClose}
      footer={<>
        {entry?.pinned && <Button tone="ghost" onClick={() => choose('auto')} busy={busy === 'auto'}>Pick automatically</Button>}
        <Button tone="ghost" onClick={() => choose(null)} busy={busy === 'null'}>Not on HowLongToBeat</Button>
      </>}
    >
      <form onSubmit={search} className="flex gap-2">
        <input value={text} onChange={(event) => setText(event.target.value)} className={inputClass} aria-label="Search HowLongToBeat" placeholder="Game name" />
        <Button type="submit" icon="search" busy={busy === 'search'} disabled={!text.trim()}>Search</Button>
      </form>
      {candidates === null ? (
        <div className="py-10 flex justify-center"><DotLoader className="text-[#0095ff]" style={{ width: '1.5rem', height: '1.5rem' }} /></div>
      ) : candidates.length === 0 ? (
        <p className="text-sm text-zinc-400 mt-5">No games found. Try fewer or different words.</p>
      ) : (
        <ul className="mt-3 divide-y divide-dotted divide-white/10">
          {candidates.map((game) => (
            <li key={game.id} className="py-3 flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <a href={game.url} target="_blank" rel="noopener noreferrer" className="text-sm font-semibold text-white hover:underline underline-offset-2">
                  {game.name}{game.year ? <span className="text-zinc-500 font-normal"> ({game.year})</span> : null}
                </a>
                {game.platforms && <div className="text-xs text-zinc-500 truncate">{game.platforms}</div>}
                <div className="text-xs font-mono text-zinc-300 mt-0.5 flex flex-wrap gap-x-3">
                  {HLTB_KINDS.map((kind) => <span key={kind.key}><span className="text-zinc-500">{kind.short}</span> {shortHours(game[kind.key])}</span>)}
                </div>
              </div>
              {entry?.game?.id === game.id
                ? <Chip tone="emerald">Current</Chip>
                : <Button size="sm" tone="primary" onClick={() => choose(game.id)} busy={busy === String(game.id)}>Use</Button>}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

export function HowLongToBeat({ titleId, titleName }) {
  const { hltb, putHltb, toast } = useApp();
  const { guest } = useAuth();
  const id = String(titleId || '').trim().toUpperCase();
  const enabled = Boolean(hltb.status?.enabled);
  const entry = hltb.titles[id] || null;
  const [picking, setPicking] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // Opening the page puts the title first in line, if it was not looked up yet.
  useEffect(() => {
    if (!id || !enabled) return undefined;
    let current = true;
    api.hltbTitle(id).then((view) => { if (current) putHltb(id, view); }).catch(() => {});
    return () => { current = false; };
  }, [id, enabled, putHltb]);

  // Titles HowLongToBeat is not asked about (no title ID, only DLC) have no entry.
  if (!id || !enabled || !entry) return null;
  const { state } = entry;
  const game = entry.game || null;
  if (guest && state === 'none') return null;

  const refresh = async () => {
    setRefreshing(true);
    try {
      putHltb(id, await api.refreshHltb(id), { force: true });
    } catch (error) {
      toast(error.message, 'error');
    }
    setRefreshing(false);
  };
  const paused = hltb.status?.pausedUntil > Date.now();
  const max = game ? Math.max(game.main, game.plus, game.full) : 0;

  return (
    <section className="space-y-3" aria-label="How long to beat">
      <SectionHeading
        tone="zinc"
        action={!guest && state !== 'pending' ? <IconButton icon="refresh" label="Look up again" onClick={refresh} disabled={refreshing} className={`!w-8 !h-8 ${refreshing ? '[&_svg]:animate-spin' : ''}`} /> : null}
      >
        How long to beat
      </SectionHeading>
      <div className="rounded bg-ps-card border border-white/10">
        {game ? (
          <>
            <div className="grid sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-dotted divide-white/10">
              {HLTB_KINDS.map((kind) => <Stat key={kind.key} kind={kind} seconds={game[kind.key]} count={game.counts?.[kind.key] || 0} max={max} />)}
            </div>
            {!timed(game) && <p className="px-4 sm:px-5 pb-3 text-xs text-zinc-400">Nobody has submitted times for this game yet.</p>}
            <div className="px-4 sm:px-5 py-3 border-t border-dotted border-white/10 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] sm:text-xs text-zinc-500">
              <span className="flex items-center gap-2 min-w-0">
                <Icon name="info" className="w-3.5 h-3.5" />
                <span className="min-w-0">
                  <a href={game.url} target="_blank" rel="noopener noreferrer" className="text-blue-300 hover:text-blue-200 underline underline-offset-2">
                    {game.name}{game.year ? ` (${game.year})` : ''}
                  </a>
                  {' '}on HowLongToBeat{entry.pinned ? ', picked by hand' : ''} · checked {timeAgo(entry.checkedAt)}
                </span>
              </span>
              {!guest && (
                <button type="button" onClick={() => setPicking(true)} className="ml-auto text-zinc-400 hover:text-white underline underline-offset-2 cursor-pointer">
                  Not this game?
                </button>
              )}
            </div>
          </>
        ) : state === 'none' ? (
          <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center gap-3 justify-between">
            <p className="text-sm text-zinc-400 flex items-center gap-2.5">
              <Icon name="search" className="w-4 h-4 text-zinc-500" />
              {entry?.pinned ? 'Marked as not on HowLongToBeat.' : `No match for “${titleName}” on HowLongToBeat.`}
            </p>
            <Button size="sm" icon="search" onClick={() => setPicking(true)} className="shrink-0">Find it</Button>
          </div>
        ) : state === 'failed' ? (
          <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center gap-3 justify-between">
            <p className="text-sm text-amber-300 flex items-center gap-2.5">
              <Icon name="warning" className="w-4 h-4" />
              <span>Could not reach HowLongToBeat{entry?.error ? `: ${entry.error}` : ''}. PKG Shelf tries again later.</span>
            </p>
            {!guest && <Button size="sm" icon="retry" onClick={refresh} busy={refreshing} className="shrink-0">Try now</Button>}
          </div>
        ) : (
          <div className="p-4 sm:p-5 flex items-center gap-3 text-sm text-zinc-400">
            <DotLoader className="text-[#0095ff] shrink-0" style={{ width: '1.1rem', height: '1.1rem' }} />
            {paused ? 'Waiting for HowLongToBeat, which asked PKG Shelf to slow down…' : 'Looking it up on HowLongToBeat…'}
          </div>
        )}
      </div>
      {picking && <GamePicker titleId={id} titleName={titleName} entry={entry} onClose={() => setPicking(false)} />}
    </section>
  );
}
