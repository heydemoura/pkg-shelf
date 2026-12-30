// Registered consoles: a PS5 running PKG Manager, a PS4 running GoldHEN or a Switch running DBI. Add by
// IP address, see whether it answers and how much room is left, pick the target.
import React, { useEffect, useState } from 'react';
import { useApp } from '../lib/store.jsx';
import { useRouter } from '../lib/router.jsx';
import { api } from '../lib/api.js';
import { PS4_INSTALL_STEP, formatBytes, isPs4, isPs5, isSwitch, timeAgo, tooOldText } from '../lib/format.js';
import { DotGlyph, DotLoader, DotMeter, Led } from '../components/dot.jsx';
import { Banner, Button, Chip, EmptyState, Field, Icon, IconButton, Modal, inputClass } from '../components/ui.jsx';
import { SyncButton } from '../components/trophies.jsx';
import { plural } from '../lib/format.js';
import { autoSyncLabel } from '../lib/trophies.js';

function StorageRow({ tag, volume, color }) {
  if (!volume || (volume.available === false)) {
    return (
      <div className="flex items-center gap-3 opacity-50">
        <span className="font-dot text-[13px] uppercase text-zinc-400 w-9 shrink-0">{tag}</span>
        <span className="font-mono text-[11px] text-zinc-500">{volume ? 'not connected' : 'no data yet'}</span>
      </div>
    );
  }
  const total = volume.total || 1;
  const used = volume.used ?? Math.max(0, total - (volume.free || 0));
  const percent = Math.min(100, Math.max(0, (used / total) * 100));
  return (
    <div className="flex items-center gap-3" title={`${formatBytes(volume.free)} free of ${formatBytes(total)} (${percent.toFixed(1)}% used)`}>
      <span className="font-dot text-[13px] uppercase text-zinc-300 w-9 shrink-0">{tag}</span>
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline justify-between gap-2 font-mono text-[11px] whitespace-nowrap">
          <span className="font-bold text-white">{formatBytes(volume.free)} free</span>
          <span className="text-zinc-500">/ {formatBytes(total)}</span>
        </div>
        <DotMeter value={percent} pitch={6} color={color} className="mt-1" label={`${tag} storage used`} />
      </div>
    </div>
  );
}

function TrophyRow({ consoleId }) {
  const { trophies, settings } = useApp();
  const status = trophies.consoles[consoleId] || {};
  const sets = new Set(Object.values(status.progress || {}).flatMap((sets_) => Object.keys(sets_))).size;
  const auto = autoSyncLabel(settings?.trophySyncMinutes);
  return (
    <div className="flex items-center gap-2.5 text-xs min-w-0">
      <DotGlyph name="trophies" cell={2} color={status.error ? '#fbbf24' : status.syncedAt ? '#7ad7ff' : '#52525b'} />
      <span className={`truncate ${status.error && !status.syncing ? 'text-amber-300' : 'text-zinc-300'}`}>
        {status.syncing ? `Syncing trophies: ${status.phase}${status.total ? ` ${status.done}/${status.total}` : ''}`
          : status.error ? `Trophy sync failed: ${status.error}`
          : status.syncedAt ? `Trophies synced ${timeAgo(status.syncedAt)} · ${plural(sets, 'game')} · ${plural((status.users || []).length, 'user')}${auto ? ` · ${auto}` : ''}`
          : 'Trophies not synced yet (needs ftpsrv on the console)'}
      </span>
    </div>
  );
}

function ConsoleCard({ entry, isTarget, jobs, onTarget, onEdit, onRemove, onRefresh }) {
  const [refreshing, setRefreshing] = useState(false);
  const status = entry.status || {};
  const unknown = status.state === 'unknown';
  const online = Boolean(status.online);
  const handheld = isSwitch(entry);
  const ps4 = isPs4(entry);
  const ps5 = isPs5(entry); // the only one with PKG Manager's storage report and trophies
  const mine = jobs.find((job) => job.consoleId === entry.id && job.state !== 'queued');
  const queued = jobs.filter((job) => job.consoleId === entry.id && job.state === 'queued').length;
  const activity = status.activity;

  const refresh = async () => {
    setRefreshing(true);
    await onRefresh(entry.id);
    setRefreshing(false);
  };

  // An install that PKG Shelf did not start (USB, another browser) shows up in
  // the console's own queue; ours may be waiting behind it.
  const working = mine && ['preparing', 'installing', 'canceling'].includes(mine.state);
  const waiting = jobs.filter((job) => job.consoleId === entry.id && (job.state === 'queued' || job.state === 'waiting' || job.state === 'checking')).length;
  let activityText = 'Idle';
  let activityTone = 'idle';
  if (!online) {
    activityText = unknown ? 'Checking connection…' : status.error || 'Not reachable';
    activityTone = unknown ? 'busy' : 'error';
  } else if (status.supported === false) {
    activityText = tooOldText(status.version);
    activityTone = 'busy';
  } else if (mine?.prompt && mine.state === 'waiting') {
    activityText = `${mine.title_name} waits: ${mine.prompt}`;
    activityTone = 'busy';
  } else if (working) {
    activityText = mine.state === 'installing' ? `${mine.copy ? 'Copying' : 'Installing'} ${mine.title_name} · ${Math.floor(mine.progress || 0)}%`
      : mine.state === 'canceling' ? `Canceling ${mine.title_name}` : `Preparing ${mine.title_name}`;
    activityTone = 'accent';
  } else if (activity) {
    activityText = `Busy outside PKG Shelf: ${activity.title_name || 'package'} · ${activity.state}${activity.state === 'installing' ? ` ${Math.floor(activity.progress)}%` : ''}`;
    activityTone = 'busy';
  } else if (mine) {
    activityText = `Starting ${mine.title_name}`;
    activityTone = 'accent';
  }
  const queuedCount = working ? queued : waiting;

  return (
    <article className={`rounded border p-5 sm:p-6 flex flex-col gap-5 ${isTarget ? 'bg-ps-card border-[#0095ff]/50' : 'bg-ps-card border-white/10'} ${!online && !unknown ? 'opacity-90' : ''}`}>
      <div className="flex items-start gap-4">
        <div className={`w-14 h-14 rounded border flex items-center justify-center shrink-0 ${online ? 'bg-[#0095ff]/10 border-[#0095ff]/30 text-[#0095ff]' : 'bg-white/5 border-white/10 text-zinc-600'}`}>
          <DotGlyph name={handheld ? 'switch' : ps4 ? 'ps4' : 'consoles'} cell={5} glow={online} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h3 className="text-lg font-bold text-white break-words min-w-0">{entry.name}</h3>
            {isTarget && <Chip tone="blue" className="!text-[10px] !py-0.5 !px-2 uppercase">Install target</Chip>}
          </div>
          <p className="font-mono text-xs text-zinc-400 mt-0.5">
            <span className="whitespace-nowrap">{entry.host}:{entry.port}</span>
            {!ps5 ? <span className="text-zinc-500 whitespace-nowrap"> · {ps4 ? 'PS4 FTP' : 'DBI FTP'}</span> : null}
            {status.version ? <span className="text-zinc-500 whitespace-nowrap"> · PKG Manager v{status.version}</span> : null}
          </p>
        </div>
        <div className={`flex items-center gap-2 px-2.5 py-1 rounded border shrink-0 ${online ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300' : unknown ? 'bg-amber-500/10 border-amber-500/30 text-amber-300' : 'bg-white/5 border-white/10 text-zinc-400'}`}>
          <Led tone={online ? 'online' : unknown ? 'busy' : 'offline'} pulse={unknown} />
          <span className="font-dot text-[13px] uppercase leading-none">{online ? 'Online' : unknown ? 'Checking' : 'Offline'}</span>
        </div>
      </div>

      {ps4 ? (
        <p className="text-xs text-zinc-400 leading-relaxed">
          {online ? <>Packages are copied to <span className="font-mono text-zinc-300">/data/pkg</span>. To install them, {PS4_INSTALL_STEP}. </>
            : 'Turn on the PS4 and its FTP server: GoldHEN > Server Settings. '}
          The PS4 doesn't report free space over FTP, so check there is room on the console.
        </p>
      ) : handheld ? (
        <p className="text-xs text-zinc-400 leading-relaxed">
          {online ? 'Ready for games. ' : 'Open DBI on the Switch and choose “Run FTP server”. Games you queue before that wait for it. '}
          DBI doesn't report storage or installed games, so check there is room on the console.
        </p>
      ) : (
      <div className="space-y-2.5">
        <StorageRow tag="INT" volume={status.storage?.internal || (status.storage ? { ...status.storage, available: true } : null)} color={online ? '#3b82f6' : '#52525b'} />
        <StorageRow tag="M.2" volume={status.storage?.nvme} color="#a855f7" />
        <StorageRow tag="USB" volume={status.storage?.usb} color="#06b6d4" />
      </div>
      )}

      <div className="flex items-center gap-2.5 text-xs border-t border-dotted border-white/10 pt-4 min-w-0">
        <Led tone={activityTone} pulse={activityTone === 'accent' || activityTone === 'busy'} />
        <span className={`${!ps5 && activityTone === 'error' ? '' : 'truncate'} ${activityTone === 'error' ? 'text-rose-300' : online && status.supported === false ? 'text-amber-300' : 'text-zinc-300'}`}>{activityText}</span>
        {queuedCount > 0 && <span className="font-mono text-zinc-500 whitespace-nowrap">{working ? '+' : ''}{queuedCount} {working ? 'queued' : 'waiting'}</span>}
        {!online && !unknown && status.lastSeenAt ? <span className="font-mono text-zinc-600 whitespace-nowrap ml-auto">seen {timeAgo(status.lastSeenAt)}</span> : null}
      </div>
      {ps5 && <TrophyRow consoleId={entry.id} />}

      <div className="flex flex-wrap items-center gap-2">
        {!isTarget && <Button size="sm" tone="primary" icon="target" onClick={() => onTarget(entry.id)}>Set as target</Button>}
        {ps5 && <SyncButton consoleId={entry.id} />}
        <Button size="sm" onClick={refresh} busy={refreshing}>
          <Icon name="refresh" className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          {online ? 'Refresh' : 'Retry'}
        </Button>
        {ps5 && <a href={entry.url} target="_blank" rel="noopener noreferrer" className="ps5-focus-item rounded font-semibold inline-flex items-center gap-2 px-3 py-1.5 text-xs bg-white/10 hover:bg-white/15 border border-white/10 text-zinc-100">
          <Icon name="external" className="w-3.5 h-3.5" />
          PKG Manager
        </a>}
        <span className="flex-1" />
        <IconButton icon="edit" label={`Edit ${entry.name}`} onClick={() => onEdit(entry)} className="!w-8 !h-8" />
        <IconButton icon="trash" label={`Remove ${entry.name}`} tone="danger" onClick={() => onRemove(entry)} className="!w-8 !h-8" />
      </div>
    </article>
  );
}

const DEFAULT_PORT = { playstation: 8844, ps4: 2121, switch: 5000 };
const TYPES = [['playstation', 'consoles', 'PlayStation 5', 'PKG Manager'], ['ps4', 'ps4', 'PlayStation 4', 'GoldHEN FTP'], ['switch', 'switch', 'Nintendo Switch', 'DBI FTP server']];
const PLACEHOLDER = { playstation: 'PS5 · Living Room', ps4: 'PS4 · Living Room', switch: 'Switch · Living Room' };

function ConsoleForm({ initial, onClose }) {
  const { addConsole, updateConsole, toast, setTargetId, consoles } = useApp();
  const editing = Boolean(initial?.id);
  const [type, setType] = useState(initial?.type || 'playstation');
  const ps5 = type === 'playstation';
  const ps4 = type === 'ps4';
  const [name, setName] = useState(initial?.name || '');
  const [host, setHost] = useState(initial?.host || '');
  const [port, setPort] = useState(String(initial?.port || DEFAULT_PORT[type]));
  const [ftpPort, setFtpPort] = useState(String(initial?.ftpPort || 2121));
  const [loaderPort, setLoaderPort] = useState(String(initial?.loaderPort || 9021));
  const [probe, setProbe] = useState(null); // { state: 'busy' } | result
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const pickType = (next) => {
    if (port === String(DEFAULT_PORT[type])) setPort(String(DEFAULT_PORT[next]));
    setType(next);
    setProbe(null);
    setError('');
  };
  const fields = () => ({
    type, name: name.trim(), host: host.trim(), port: Number(port) || DEFAULT_PORT[type],
    ...(!ps5 ? {} : { ftpPort: Number(ftpPort) || 2121, loaderPort: Number(loaderPort) || 9021 }),
  });

  const test = async () => {
    setError('');
    setProbe({ state: 'busy' });
    try {
      setProbe(await api.probeConsole(fields()));
    } catch (failure) {
      setProbe(null);
      setError(failure.message);
    }
  };

  const save = async (event) => {
    event?.preventDefault();
    setError('');
    setSaving(true);
    try {
      if (editing) {
        await updateConsole(initial.id, fields());
        toast('Console updated', 'success');
      } else {
        const created = await addConsole(fields());
        if (!consoles.length) setTargetId(created.id);
        toast(`${created.name} added`, 'success');
      }
      onClose();
    } catch (failure) {
      setError(failure.message);
      setSaving(false);
    }
  };

  return (
    <Modal
      title={editing ? 'Edit console' : 'Add console'}
      onClose={onClose}
      footer={<>
        <Button tone="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={test} disabled={!host.trim()} busy={probe?.state === 'busy'}>Test connection</Button>
        <Button tone="primary" onClick={save} disabled={!host.trim()} busy={saving}>{editing ? 'Save' : 'Add console'}</Button>
      </>}
    >
      <form onSubmit={save} className="space-y-4">
        {!editing && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5" role="radiogroup" aria-label="Console type">
            {TYPES.map(([value, glyph, label, app]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={type === value}
                onClick={() => pickType(value)}
                className={`ps5-focus-item rounded border p-3 flex sm:flex-col items-center sm:items-start gap-3 text-left cursor-pointer transition-colors ${type === value ? 'bg-[#0095ff]/10 border-[#0095ff]/50 text-[#0095ff]' : 'bg-white/5 border-white/10 text-zinc-500 hover:bg-white/10'}`}
              >
                <DotGlyph name={glyph} cell={3.5} glow={type === value} />
                <span className="min-w-0">
                  <span className={`block text-sm font-bold ${type === value ? 'text-white' : 'text-zinc-300'}`}>{label}</span>
                  <span className="block text-xs text-zinc-400">{app}</span>
                </span>
              </button>
            ))}
          </div>
        )}
        <Field label="Name" hint="Shown on installs and in the target picker.">
          <input className={`${inputClass} !font-sans`} value={name} onChange={(event) => setName(event.target.value)} placeholder={PLACEHOLDER[type]} maxLength={48} />
        </Field>
        <div className="grid grid-cols-[1fr_5.5rem] gap-3">
          <Field label="IP address">
            <input className={inputClass} value={host} onChange={(event) => { setHost(event.target.value); setProbe(null); }} placeholder="192.168.0.50" inputMode="decimal" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          </Field>
          <Field label="Port">
            <input className={inputClass} value={port} onChange={(event) => { setPort(event.target.value.replace(/\D/g, '').slice(0, 5)); setProbe(null); }} inputMode="numeric" />
          </Field>
        </div>
        {ps5 && <div className="grid grid-cols-2 gap-3">
          <Field label="FTP port">
            <input className={inputClass} value={ftpPort} onChange={(event) => setFtpPort(event.target.value.replace(/\D/g, '').slice(0, 5))} inputMode="numeric" aria-label="FTP port" />
          </Field>
          <Field label="ELF loader port">
            <input className={inputClass} value={loaderPort} onChange={(event) => setLoaderPort(event.target.value.replace(/\D/g, '').slice(0, 5))} inputMode="numeric" aria-label="ELF loader port" />
          </Field>
        </div>}
        <p className="text-xs text-zinc-500 leading-relaxed">
          {ps4 ? <>On the PS4, turn on the FTP server in GoldHEN &gt; Server Settings and leave it on. The port is 2121 unless you use another one. Only a PS4 is accepted here, so it has to answer before you can {editing ? 'save a new address' : 'add it'}.</> : !ps5
            ? 'On the Switch, open DBI and choose “Run FTP server”: it shows the address to enter here. The port is 5000 unless you use another one. If DBI closes the server after installing, open it again for the next games.'
            : <>PKG Manager must be running on the console. Its address is shown in the PS5 network settings; the port is 8844 unless you changed it. Trophies are read through the console's FTP server (ftpsrv, port 2121). Uninstalling sends a small payload to its ELF loader (elfldr, port 9021).</>}
        </p>

        {error && <Banner tone="rose">{error}</Banner>}
        {probe?.state === 'busy' && (
          <div className="p-3.5 rounded border border-white/10 bg-white/5 flex items-center gap-3 text-sm text-zinc-300">
            <DotLoader className="text-[#0095ff]" style={{ width: '1.1rem', height: '1.1rem' }} />
            Contacting {host.trim()}…
          </div>
        )}
        {probe && probe.state !== 'busy' && (probe.online && probe.supported === false ? (
          <div className="p-3.5 rounded border border-amber-500/30 bg-amber-500/10 flex items-start gap-3 text-sm text-amber-200">
            <Led tone="busy" className="mt-1.5" />
            <div>
              <div className="font-semibold">PKG Manager v{probe.version} answered</div>
              <div className="text-xs text-amber-200/70 mt-0.5">{tooOldText(probe.version)}</div>
            </div>
          </div>
        ) : probe.online ? (
          <div className="p-3.5 rounded border border-emerald-500/30 bg-emerald-500/10 flex items-start gap-3 text-sm text-emerald-200">
            <Led tone="online" className="mt-1.5" />
            <div>
              <div className="font-semibold">{ps4 ? 'PS4 found' : !ps5 ? 'DBI answered' : `PKG Manager v${probe.version} answered`}</div>
              {probe.storage && <div className="font-mono text-xs text-emerald-200/70 mt-0.5">{formatBytes(probe.storage.internal?.free ?? probe.storage.free)} free of {formatBytes(probe.storage.internal?.total ?? probe.storage.total)} internal</div>}
            </div>
          </div>
        ) : (
          <div className="p-3.5 rounded border border-amber-500/30 bg-amber-500/10 flex items-start gap-3 text-sm text-amber-200">
            <Led tone="busy" className="mt-1.5" />
            <div>
              <div className="font-semibold">{probe.wrongConsole ? `${probe.host}:${probe.port} is not a PS4` : `No answer from ${probe.host}:${probe.port}`}</div>
              <div className="text-xs text-amber-200/70 mt-0.5">{probe.error}{ps4 ? '' : ' You can still save it and retry later.'}</div>
            </div>
          </div>
        ))}
        <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
      </form>
    </Modal>
  );
}

function RemoveDialog({ entry, pending, onClose }) {
  const { removeConsole, toast } = useApp();
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    if (await removeConsole(entry.id)) toast(`${entry.name} removed`, 'info');
    onClose();
  };
  return (
    <Modal
      title="Remove console"
      onClose={onClose}
      footer={<>
        <Button tone="ghost" onClick={onClose}>Keep</Button>
        <Button tone="danger" icon="trash" onClick={confirm} busy={busy}>Remove</Button>
      </>}
    >
      <p className="text-sm text-zinc-300 leading-relaxed">
        Remove <strong className="text-white">{entry.name}</strong> (<span className="font-mono">{entry.host}</span>) from PKG Shelf? Nothing changes on the console itself.
      </p>
      {pending > 0 && <p className="text-sm text-amber-300 mt-3">{pending} pending install{pending === 1 ? '' : 's'} for this console will be canceled.</p>}
    </Modal>
  );
}

export default function ConsolesView() {
  const { ready, consoles, target, setTargetId, pendingInstalls, refreshConsole } = useApp();
  const { search, navigate } = useRouter();
  const [form, setForm] = useState(null);
  const [removing, setRemoving] = useState(null);

  // "Add console" links from other screens land here with ?add=1.
  useEffect(() => {
    if (new URLSearchParams(search).has('add')) {
      setForm({});
      navigate('/consoles', { replace: true });
    }
  }, [search, navigate]);

  const online = consoles.filter((entry) => entry.status?.online).length;

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      <div className="flex items-end justify-between gap-4 border-b border-white/10 pb-5">
        <div className="flex flex-col sm:flex-row sm:items-end gap-2.5 sm:gap-6 min-w-0">
          <h2 className="font-dot text-3xl sm:text-4xl uppercase text-white leading-none">Consoles</h2>
          {consoles.length > 0 && (
            <div className="flex items-center gap-2 pb-0.5">
              <Led tone={online ? 'online' : 'offline'} />
              <span className="font-mono text-xs text-zinc-400 whitespace-nowrap">{online} of {consoles.length} online</span>
            </div>
          )}
        </div>
        {consoles.length > 0 && <Button tone="accent" icon="plus" onClick={() => setForm({})} className="font-bold shrink-0">Add<span className="hidden sm:inline"> console</span></Button>}
      </div>

      {ready && consoles.length === 0 ? (
        <EmptyState glyph="consoles" title="No consoles yet" action={<Button tone="primary" icon="plus" onClick={() => setForm({})} className="font-bold">Add console</Button>}>
          Start <span className="text-zinc-200">PKG Manager</span> on your PS5, <span className="text-zinc-200">GoldHEN's FTP server</span> on your PS4, or DBI's <span className="text-zinc-200">FTP server</span> on your Nintendo Switch, then register the console by its IP address.
        </EmptyState>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-5">
          {consoles.map((entry) => (
            <ConsoleCard
              key={entry.id}
              entry={entry}
              isTarget={target?.id === entry.id}
              jobs={pendingInstalls}
              onTarget={setTargetId}
              onEdit={setForm}
              onRemove={setRemoving}
              onRefresh={refreshConsole}
            />
          ))}
        </div>
      )}

      {form && <ConsoleForm initial={form} onClose={() => setForm(null)} />}
      {removing && <RemoveDialog entry={removing} pending={pendingInstalls.filter((job) => job.consoleId === removing.id).length} onClose={() => setRemoving(null)} />}
    </div>
  );
}
