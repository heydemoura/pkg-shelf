// Installation progress and queue. The layout follows PKG Manager's install queue
// view (active item as a hero, the queue beside it) with the meters rebuilt as
// dot-matrix displays, plus a history of finished installs.
import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../lib/store.jsx';
import { Link, titlePath } from '../lib/router.jsx';
import { ACTIVE_STATES, FINISHED_STATES } from '../lib/titles.js';
import { PS4_INSTALL_STEP, formatBytes, formatDuration, formatEta, formatSpeed, formatVersion, KIND_LABEL, timeAgo } from '../lib/format.js';
import { DotMeter, Led, SectionHeading } from '../components/dot.jsx';
import { Button, Cover, EmptyState, IconButton, Icon } from '../components/ui.jsx';

const STATE_CHIP = {
  checking: 'Checking package',
  waiting: 'Waiting for console',
  preparing: 'Preparing installation',
  installing: 'Installing',
  canceling: 'Canceling installation',
};
const stateText = (job) => (job.copy && job.state === 'canceling' ? 'Canceling copy' : job.state === 'installing' && job.copy ? 'Copying to PS4' : job.state === 'installing' ? `Installing to ${job.platform === 'Switch' ? 'Switch' : 'PS5'}` : STATE_CHIP[job.state] || job.state);
const FINISHED_LABEL = { completed: 'Installed', failed: 'Failed', canceled: 'Canceled' };

const titleOf = (job) => job.title_name || job.filename || 'Package';
const titleLink = (job) => titlePath((job.title_id || '').toUpperCase() || job.title_name || job.filename);

function useNow(active) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function Stat({ label, value, className = '' }) {
  return (
    <div className={`flex flex-col ${className}`}>
      <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-zinc-500">{label}</span>
      <span className="font-mono text-sm text-zinc-100 whitespace-nowrap">{value || '—'}</span>
    </div>
  );
}

function ActiveInstall({ job, now, solo, queuedBehind, onCancel }) {
  const installing = job.state === 'installing';
  const sentPercent = job.total_bytes ? (job.sent_bytes / job.total_bytes) * 100 : 0;
  // What the console has written is the honest number; before it reports
  // anything, fall back to what has been handed over.
  const percent = installing ? Math.max(job.progress || 0, 0) || sentPercent : 0;
  const finishing = installing && (/^Finishing/.test(job.prompt || '') || (job.sent_bytes >= job.total_bytes && percent < 100));
  const waitingText = job.state === 'waiting' && job.queue_ahead > 0 ? `${job.queue_ahead} install${job.queue_ahead === 1 ? '' : 's'} ahead on the console` : '';
  const detail = job.prompt || (finishing ? (job.copy ? 'Finishing copy' : 'Finishing installation') : waitingText);

  const chip = (
    <div className={`px-3.5 py-1 rounded text-xs uppercase font-bold tracking-wider border flex items-center gap-2 ${job.state === 'canceling' ? 'bg-amber-500/20 text-amber-300 border-amber-500/30' : 'bg-blue-500/20 text-blue-300 border-blue-500/30'}`}>
      <Led tone={job.state === 'canceling' ? 'busy' : 'accent'} pulse />
      {stateText(job)}
    </div>
  );

  return (
    <article aria-label={titleOf(job)} className={`rounded border border-white/10 bg-ps-card/60 ${solo ? 'px-5 sm:px-8 py-7' : 'p-5'}`}>
      <div className={`flex ${solo ? 'flex-col items-center text-center' : 'flex-col sm:flex-row sm:items-start'} gap-5`}>
        <div className={`flex flex-col ${solo ? 'items-center' : 'items-start'} gap-4 shrink-0`}>
          {solo && chip}
          <Link to={titleLink(job)} className="block rounded ps5-focus-item">
            <Cover icon={job.icon} title={titleOf(job)} eager className={`${solo ? 'w-44 sm:w-56' : 'w-28 sm:w-36'} border-white/20 shadow-2xl`} />
          </Link>
        </div>

        <div className={`min-w-0 flex-1 w-full ${solo ? 'max-w-2xl' : ''}`}>
          {!solo && <div className="mb-2.5 flex">{chip}</div>}
          <h2 className={`font-black text-white truncate ${solo ? 'text-2xl sm:text-3xl' : 'text-xl'}`} title={titleOf(job)}>{titleOf(job)}</h2>
          <p className="text-xs sm:text-sm font-mono text-zinc-400 mt-1">
            {job.title_id ? `${job.title_id} • ` : ''}<span className="uppercase">{job.kind}</span>{job.version ? ` • ${formatVersion(job.version)}` : ''} • {formatBytes(job.total_bytes)}
          </p>
          <p className={`text-xs text-zinc-300 mt-2 flex items-center gap-2 ${solo ? 'justify-center' : ''}`}>
            <Icon name="target" className="w-3.5 h-3.5 text-zinc-500" />
            <span className="font-semibold">{job.console_name}</span>
            <span className="font-mono text-zinc-500">{job.console_host}</span>
          </p>
          {detail && <p className="text-xs text-blue-300 font-medium mt-2">{detail}</p>}

          <div className="mt-5">
            <div className="flex items-end justify-between gap-4 mb-2.5">
              <span className={`font-dot text-white leading-none ${solo ? 'text-6xl sm:text-7xl' : 'text-5xl'}`}>
                {installing ? percent.toFixed(percent >= 100 ? 0 : 1) : '--'}<span className="text-[0.5em] text-zinc-400">%</span>
              </span>
              <div className="hidden sm:flex items-end gap-7 text-left">
                <Stat label="Speed" value={formatSpeed(job.speed)} />
                <Stat label="Remaining" value={finishing ? 'finishing' : formatEta(job.eta_seconds)} />
                <Stat label="Elapsed" value={formatDuration(job.started_at ? now - job.started_at : 0)} />
              </div>
            </div>
            <DotMeter value={installing ? percent : null} rows={solo ? 3 : 2} pitch={solo ? 10 : 8} active label={`${titleOf(job)} ${job.copy ? 'copy' : 'installation'} progress`} />
            <div className="flex justify-between items-center text-xs font-mono text-zinc-400 mt-2.5">
              <span>{installing ? `${formatBytes(job.downloaded_bytes || job.sent_bytes)} / ${formatBytes(job.total_bytes)}` : stateText(job)}</span>
              <span>{job.attempt > 1 ? `attempt ${job.attempt}` : ''}</span>
            </div>
            <div className="grid grid-cols-3 gap-3 text-left mt-4 pt-4 border-t border-dotted border-white/10 sm:hidden">
              <Stat label="Speed" value={formatSpeed(job.speed)} />
              <Stat label="Remaining" value={finishing ? 'finishing' : formatEta(job.eta_seconds)} />
              <Stat label="Elapsed" value={formatDuration(job.started_at ? now - job.started_at : 0)} />
            </div>
          </div>

          <div className={`flex items-center gap-3 mt-6 ${solo ? 'justify-center' : ''}`}>
            <Button onClick={() => onCancel(job)} disabled={job.state === 'canceling'} className={`px-6 ${job.state === 'canceling' ? '' : 'hover:!bg-rose-600/80 hover:!text-white'}`}>
              {job.state === 'canceling' ? 'Canceling…' : job.copy ? 'Cancel copy' : 'Cancel install'}
            </Button>
            {queuedBehind > 0 && <span className="text-xs text-zinc-500 font-mono">+{queuedBehind} queued<span className="hidden sm:inline"> for this console</span></span>}
          </div>
        </div>
      </div>
    </article>
  );
}

function JobRow({ job, now, children, tone = 'default' }) {
  const finished = FINISHED_STATES.has(job.state);
  const stateColor = job.state === 'completed' ? 'text-emerald-400' : job.state === 'failed' ? 'text-amber-300' : job.state === 'canceled' ? 'text-zinc-400' : 'text-blue-300';
  return (
    <article className={`p-3.5 sm:p-4 border rounded flex items-center gap-3.5 ${tone === 'queued' ? 'bg-white/[0.02] border-white/10' : 'bg-ps-card border-white/10'}`}>
      <Link to={titleLink(job)} className="block rounded ps5-focus-item shrink-0">
        <Cover icon={job.icon} title={titleOf(job)} className="w-14 sm:w-16 border-white/15" />
      </Link>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <h4 className="font-bold text-white truncate text-sm sm:text-base leading-tight" title={titleOf(job)}>{titleOf(job)}</h4>
          <span className="text-[11px] text-zinc-400 shrink-0 uppercase font-mono bg-white/5 px-1.5 py-0.5 rounded border border-white/10">{KIND_LABEL[job.kind] || job.kind}</span>
        </div>
        <p className={`text-xs mt-1 font-medium ${stateColor}`}>
          {finished ? (job.copy && job.state === 'completed' ? 'Copied' : FINISHED_LABEL[job.state]) : `Queued${job.queue_position ? ` · #${job.queue_position}` : ''}`}
          {finished && job.finished_at ? <span className="text-zinc-500 font-normal"> · {timeAgo(job.finished_at, now)}{job.state === 'completed' && job.started_at ? ` · took ${formatDuration(job.finished_at - job.started_at)}` : ''}</span> : null}
        </p>
        <p className="text-xs text-zinc-400 mt-0.5 truncate font-mono">
          {job.title_id ? `${job.title_id} · ` : ''}{formatBytes(job.total_bytes)} · <span className="text-zinc-300">{job.console_name}</span>
        </p>
        {job.copy && job.state === 'completed' && <p className="text-xs text-zinc-300 mt-1">To install it, {PS4_INSTALL_STEP}.</p>}
        {job.error && job.state !== 'canceled' && <p className="text-xs text-amber-300 mt-1 break-words">{job.error}</p>}
      </div>
      <div className="shrink-0 flex items-center gap-2">{children}</div>
    </article>
  );
}

export default function InstallsView() {
  const { ready, installs, cancelInstall, retryInstall, removeInstall, clearInstalls } = useApp();
  const [filter, setFilter] = useState('all');

  const active = useMemo(() => installs.filter((job) => ACTIVE_STATES.has(job.state)).sort((a, b) => a.started_at - b.started_at), [installs]);
  const queued = useMemo(() => installs.filter((job) => job.state === 'queued').sort((a, b) => a.order - b.order), [installs]);
  const finished = useMemo(() => installs.filter((job) => FINISHED_STATES.has(job.state)).sort((a, b) => b.finished_at - a.finished_at), [installs]);
  const shown = filter === 'all' ? finished : finished.filter((job) => job.state === filter);
  const now = useNow(active.length > 0 || finished.length > 0);
  const counts = useMemo(() => ({
    all: finished.length,
    completed: finished.filter((job) => job.state === 'completed').length,
    failed: finished.filter((job) => job.state === 'failed').length,
    canceled: finished.filter((job) => job.state === 'canceled').length,
  }), [finished]);

  if (ready && installs.length === 0) {
    return (
      <div className="max-w-3xl mx-auto pt-4">
        <EmptyState glyph="installs" title="Install queue is empty" action={<Link to="/" className="ps5-focus-item px-5 py-2.5 rounded bg-blue-600 hover:bg-blue-500 text-white text-sm font-bold">Browse library</Link>}>
          No installations yet. Open a title on the shelf and send it to a console to see its progress here.
        </EmptyState>
      </div>
    );
  }

  const solo = active.length === 1;
  const showSide = queued.length > 0;

  return (
    <div className="space-y-8">
      {(active.length > 0 || queued.length > 0) && (
        <div className="flex flex-col xl:flex-row gap-6 items-start">
          <div className={`w-full space-y-4 ${showSide ? 'xl:w-[62%] xl:shrink-0' : solo ? 'max-w-4xl mx-auto' : ''}`}>
            {active.length > 0 ? active.map((job) => (
              <ActiveInstall
                key={job.id}
                job={job}
                now={now}
                solo={solo}
                queuedBehind={queued.filter((entry) => entry.consoleId === job.consoleId).length}
                onCancel={(entry) => cancelInstall(entry.id)}
              />
            )) : (
              <div className="rounded border border-white/10 bg-ps-card/60 p-8 text-center text-sm text-zinc-400">Starting the next install…</div>
            )}
          </div>

          {showSide && (
            <div className="w-full xl:w-auto xl:flex-1 xl:min-w-0 rounded bg-ps-card border border-white/10 p-4 sm:p-5">
              <SectionHeading count={queued.length} tone="blue">Up next</SectionHeading>
              <div className="space-y-3 mt-4">
                {queued.map((job) => (
                  <JobRow key={job.id} job={job} now={now} tone="queued">
                    <IconButton icon="close" label="Remove from queue" tone="danger" onClick={() => cancelInstall(job.id)} />
                  </JobRow>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {finished.length > 0 && (
        <section className="space-y-4">
          <SectionHeading count={finished.length} tone="zinc" action={<Button size="sm" onClick={clearInstalls}>Clear finished</Button>}>History</SectionHeading>
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar" role="group" aria-label="Filter history">
            {[['all', 'All'], ['completed', finished.some((job) => job.copy) ? 'Done' : 'Installed'], ['failed', 'Failed'], ['canceled', 'Canceled']].map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setFilter(value)}
                aria-pressed={filter === value}
                disabled={value !== 'all' && !counts[value]}
                className={`ps5-focus-item px-3 py-1.5 rounded border text-xs font-bold uppercase whitespace-nowrap cursor-pointer disabled:opacity-30 disabled:cursor-default ${filter === value ? 'bg-white text-black border-white' : 'bg-white/5 text-zinc-300 border-white/10 hover:bg-white/10'}`}
              >
                {label} <span className={`font-mono ${filter === value ? 'text-zinc-600' : 'text-zinc-500'}`}>{counts[value]}</span>
              </button>
            ))}
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {shown.map((job) => (
              <JobRow key={job.id} job={job} now={now}>
                {job.state === 'completed' ? (
                  <div title={job.copy ? 'Copied' : 'Installed'} className="w-10 h-10 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 flex items-center justify-center">
                    <Icon name="check" className="w-5 h-5" strokeWidth={2.5} />
                  </div>
                ) : (
                  <IconButton icon="retry" label="Retry installation" tone="primary" onClick={() => retryInstall(job.id)} />
                )}
                <IconButton icon="close" label="Remove from history" onClick={() => removeInstall(job.id)} />
              </JobRow>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
