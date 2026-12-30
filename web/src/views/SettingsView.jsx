// Library folders, scan schedule, trophy sync, game lengths and credits.
import React, { useEffect, useState } from 'react';
import { useApp } from '../lib/store.jsx';
import { api, locked } from '../lib/api.js';
import { plural, timeAgo } from '../lib/format.js';
import { DotLoader, Led, SectionHeading } from '../components/dot.jsx';
import { Banner, Button, Icon, IconButton, Modal, Switch, inputClass } from '../components/ui.jsx';
import { useInstall } from '../lib/install.js';
import { useAuth } from '../lib/auth.jsx';
import { desktopApp } from '../lib/desktop.js';

const INTERVAL_LABEL = { 0: 'Only when I press Rescan', 5: 'Every 5 minutes', 10: 'Every 10 minutes', 30: 'Every 30 minutes', 60: 'Every hour', 360: 'Every 6 hours', 1440: 'Once a day' };
const TROPHY_INTERVAL_LABEL = { 0: 'Only when I press Sync', 5: 'Every 5 minutes', 15: 'Every 15 minutes', 30: 'Every 30 minutes', 60: 'Every hour' };

// The console keys that open the metadata in Switch packages (server/switch/keys.js).
function SwitchKeySettings() {
  const { settings, saveSettings, library, toast } = useApp();
  const [draft, setDraft] = useState(settings.switchKeysPath || '');
  const [saving, setSaving] = useState(false);
  useEffect(() => { setDraft(settings.switchKeysPath || ''); }, [settings.switchKeysPath]);
  const keys = settings.switchKeys || {};
  const switchFiles = library.packages.filter((pkg) => pkg.platform === 'Switch');
  const limited = switchFiles.filter((pkg) => pkg.limited).length;
  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    const saved = await saveSettings({ switchKeysPath: draft.trim() });
    setSaving(false);
    if (saved) toast(saved.switchKeys.found ? 'Switch keys found. Reading packages…' : saved.switchKeys.error || 'No Switch keys found', saved.switchKeys.found ? 'success' : 'error');
  };
  return (
    <section className="space-y-4">
      <SectionHeading tone="blue">Nintendo Switch keys</SectionHeading>
      <p className="text-sm text-zinc-400 leading-relaxed">
        Names, versions and cover art are encrypted inside Switch packages. Give PKG Shelf the <span className="font-mono text-zinc-300">prod.keys</span> file dumped from your own console to read them. Without it, Switch games are listed by file name and still install.
      </p>
      <div className="rounded p-4 sm:p-5 bg-ps-card border border-white/10 space-y-4">
        <div className="flex items-start gap-2.5 text-sm min-w-0">
          <Led tone={keys.found ? 'online' : keys.error ? 'error' : 'offline'} className="mt-1.5" />
          <div className="min-w-0">
            <div className="font-semibold text-white">{keys.found ? 'Keys found' : keys.error || 'No keys found'}</div>
            {keys.path && <div className="font-mono text-xs text-zinc-400 mt-0.5 break-all">{keys.path}</div>}
            {limited > 0 && (
              <div className="text-xs text-amber-300 mt-1">
                {plural(limited, 'package')} of {switchFiles.length} {limited === 1 ? 'is' : 'are'} listed by file name{keys.found ? ': made for a newer system than these keys cover' : ''}.
              </div>
            )}
          </div>
        </div>
        <form onSubmit={save} className="flex flex-col sm:flex-row gap-2.5">
          <input className={`${inputClass} flex-1`} value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Automatic: data folder, then ~/.switch/prod.keys" aria-label="Path of prod.keys" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          <Button type="submit" busy={saving} disabled={draft.trim() === (settings.switchKeysPath || '')}>Save</Button>
        </form>
      </div>
    </section>
  );
}

// How long to beat, from HowLongToBeat (server/hltb): on or off, and how far
// the lookups for the shelf have come.
function GameLengthSettings() {
  const { settings, saveSettings, hltb } = useApp();
  const on = settings.hltbEnabled !== false;
  const status = hltb.status;
  const missing = status ? status.checked - status.found : 0;
  const paused = status?.pausedUntil > Date.now();
  return (
    <section className="space-y-4">
      <SectionHeading tone="zinc">Game lengths</SectionHeading>
      <div className="rounded bg-ps-card border border-white/10 divide-y divide-dotted divide-white/10">
        <div className="p-4 sm:p-5 flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-semibold text-white">How long to beat</div>
            <div className="text-xs text-zinc-500 mt-0.5 leading-relaxed">
              Main Story, Main + Extras and Completionist times on each game's page, from{' '}
              <a href="https://howlongtobeat.com" target="_blank" rel="noopener noreferrer" className="text-blue-300 hover:text-blue-200 underline underline-offset-2">HowLongToBeat</a>.
              PKG Shelf looks up the names of the games on your shelf there, a few seconds apart, and keeps the answers.
            </div>
          </div>
          <Switch checked={on} onChange={(value) => saveSettings({ hltbEnabled: value })} label="Look up how long games take to beat" />
        </div>
        {on && status && status.titles > 0 && (
          <div className="p-4 sm:p-5 flex items-center gap-3 min-w-0">
            {status.busy ? <DotLoader className="text-[#0095ff] shrink-0" style={{ width: '1.1rem', height: '1.1rem' }} /> : <Led tone={paused || status.lastError ? 'busy' : 'online'} />}
            <div className="min-w-0">
              <div className="text-sm font-semibold text-white">{status.found} of {plural(status.titles, 'game')} found</div>
              <div className="text-xs text-zinc-500 mt-0.5">
                {paused ? `HowLongToBeat asked PKG Shelf to slow down; it carries on in ${Math.max(1, Math.ceil((status.pausedUntil - Date.now()) / 60000))} min.`
                  : status.due ? `Looking up ${plural(status.due, 'more game')}…${status.lastError ? ` Last error: ${status.lastError}` : ''}`
                  : `Everything looked up${missing > 0 ? ` · ${missing} not on HowLongToBeat` : ''}.`}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

// Starts in the folder typed into the path field, if there is one.
function FolderBrowser({ start, onPick, onClose }) {
  const [listing, setListing] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const open = async (path) => {
    setLoading(true);
    setError('');
    try {
      setListing(await api.browse(path));
    } catch (failure) {
      setError(failure.message);
    }
    setLoading(false);
  };
  useEffect(() => {
    (async () => {
      if (start) {
        try {
          setListing(await api.browse(start));
          setLoading(false);
          return;
        } catch { /* fall back to the home folder */ }
      }
      await open('');
    })();
  }, []);

  return (
    <Modal
      title="Choose folder"
      wide
      onClose={onClose}
      footer={<>
        <Button tone="ghost" onClick={onClose}>Cancel</Button>
        <Button tone="primary" disabled={!listing} onClick={() => onPick(listing.path)}>Use this folder</Button>
      </>}
    >
      {listing?.roots?.length > 1 && (
        <div className="flex flex-wrap gap-1.5 mb-3" role="group" aria-label="Drives">
          {listing.roots.map((root) => (
            <button
              key={root}
              type="button"
              onClick={() => open(root)}
              aria-pressed={listing.path.toLowerCase().startsWith(root.toLowerCase())}
              className={`ps5-focus-item px-3 py-1.5 rounded border font-mono text-xs cursor-pointer ${listing.path.toLowerCase().startsWith(root.toLowerCase()) ? 'bg-[#0095ff]/20 border-[#0095ff]/50 text-white' : 'bg-white/5 border-white/10 text-zinc-300 hover:bg-white/10'}`}
            >
              {root.replace(/\\$/, '')}
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2 mb-3">
        <IconButton icon="up" label="Parent folder" disabled={!listing?.parent} onClick={() => open(listing.parent)} className="!w-9 !h-9" />
        <div className="flex-1 min-w-0 bg-ps-field border border-white/10 rounded px-3 py-2 font-mono text-xs text-zinc-200 truncate" title={listing?.path}>{listing?.path || '…'}</div>
      </div>
      {error && <Banner tone="rose">{error}</Banner>}
      <div className="border border-white/10 rounded bg-black/30 h-72 overflow-y-auto">
        {loading ? (
          <div className="h-full flex items-center justify-center"><DotLoader className="text-[#0095ff]" /></div>
        ) : listing && listing.folders.length === 0 ? (
          <div className="h-full flex items-center justify-center text-sm text-zinc-500">No sub-folders here</div>
        ) : listing ? (
          listing.folders.map((folder) => (
            <button key={folder.path} type="button" onClick={() => open(folder.path)} className="w-full px-3.5 py-2.5 flex items-center gap-3 text-left text-sm text-zinc-200 hover:bg-white/5 border-b border-dotted border-white/10 last:border-b-0 cursor-pointer">
              <Icon name="folder" className="w-4 h-4 text-[#0095ff]" />
              <span className="truncate flex-1">{folder.name}</span>
              <Icon name="chevronRight" className="w-3.5 h-3.5 text-zinc-600" />
            </button>
          ))
        ) : null}
      </div>
      {listing && (
        <p className="text-xs text-zinc-500 mt-3 font-mono">
          {listing.packages > 0 ? `${plural(listing.packages, '.pkg file')} directly in this folder` : 'No .pkg files directly in this folder'} · sub-folders are scanned too
        </p>
      )}
    </Modal>
  );
}

// In the desktop app's own window: where else PKG Shelf can be opened while
// the app runs (a phone, another computer), instead of installing the page.
function DesktopApp() {
  const [addresses, setAddresses] = useState([]);
  useEffect(() => {
    desktopApp.addresses().then(setAddresses).catch(() => {});
  }, []);
  return (
    <section className="space-y-4">
      <SectionHeading tone="zinc">PKG Shelf app</SectionHeading>
      <div className="rounded bg-ps-card border border-white/10 divide-y divide-dotted divide-white/10">
        <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-white">On your phone or another computer</div>
            <div className="text-xs text-zinc-500 mt-0.5 leading-relaxed">
              While this app runs, PKG Shelf also opens in a browser on your network{addresses.length ? ':' : '.'}
            </div>
            {addresses.length > 0 && (
              <ul className="mt-2 space-y-1">
                {addresses.map((address) => <li key={address} className="font-mono text-sm text-zinc-200 break-all">{address}</li>)}
              </ul>
            )}
          </div>
          <Button icon="external" onClick={() => desktopApp.openInBrowser()} className="shrink-0">Open in browser</Button>
        </div>
      </div>
    </section>
  );
}

// Installing PKG Shelf on this device as an app (see lib/install.js).
function InstallApp() {
  const install = useInstall();
  const { toast } = useApp();
  const action = install.installed ? (
    <span className="flex items-center gap-2 text-sm text-emerald-300 shrink-0"><Led tone="online" />Installed on this device</span>
  ) : install.canPrompt ? (
    <Button tone="primary" icon="download" className="shrink-0 font-bold" onClick={async () => { if (await install.prompt()) toast('PKG Shelf installed', 'success'); }}>Install PKG Shelf</Button>
  ) : null;
  const hint = install.installed ? 'Opens from its icon in its own window.'
    : install.canPrompt ? 'Adds PKG Shelf to your home screen or app list. It opens in its own window.'
    : install.ios ? 'In Safari, tap Share, then "Add to Home Screen".'
    : !install.secure ? 'Your browser offers this only on a secure address: open PKG Shelf from an https:// address (for example through a reverse proxy on your network).'
    : 'Use your browser\'s menu: "Install app" or "Add to Home screen".';
  return (
    <section className="space-y-4">
      <SectionHeading tone="zinc">App</SectionHeading>
      <div className="rounded bg-ps-card border border-white/10 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold text-white">Install PKG Shelf on this device</div>
          <div className="text-xs text-zinc-500 mt-0.5 leading-relaxed">{hint}</div>
        </div>
        {action}
      </div>
    </section>
  );
}

// Asking for a password on new browsers and devices (see server/auth.js).
const FIELD_LABELS = { current: 'Current password', password: 'New password', repeat: 'New password again' };
const GUEST_LABELS = { current: 'Your password', password: 'Guest password', repeat: 'Guest password again' };
const PASSWORD_DIALOGS = {
  set: {
    title: 'Set password', fields: ['password', 'repeat'], action: 'Set password',
    note: 'Every other browser and device will ask for it. Forgot it? Run PKG Shelf once with --clear-password.',
    submit: (values) => api.setPassword(undefined, values.password),
  },
  change: {
    title: 'Change password', fields: ['current', 'password', 'repeat'], action: 'Change password',
    note: 'Other browsers and devices are signed out and ask for the new password. Guests stay signed in.',
    submit: (values) => api.setPassword(values.current, values.password),
  },
  remove: {
    title: 'Remove password', fields: ['current'], action: 'Remove password', danger: true,
    note: 'PKG Shelf will open for anyone who can reach it, as before. The guest password goes too.',
    submit: (values) => api.removePassword(values.current),
  },
  'guest-set': {
    title: 'Set guest password', fields: ['password', 'repeat', 'current'], action: 'Set guest password', labels: GUEST_LABELS,
    note: 'Whoever signs in with it can browse the library and download packages. They don\'t see your consoles, what is installed on them, or installs.',
    submit: (values) => api.setGuestPassword(values.current, values.password),
  },
  'guest-change': {
    title: 'Change guest password', fields: ['password', 'repeat', 'current'], action: 'Change guest password', labels: GUEST_LABELS,
    note: 'Guests are signed out and ask for the new guest password.',
    submit: (values) => api.setGuestPassword(values.current, values.password),
  },
  'guest-remove': {
    title: 'Remove guest password', fields: ['current'], action: 'Remove guest password', danger: true, labels: GUEST_LABELS,
    note: 'Guests are signed out and can\'t sign in again.',
    submit: (values) => api.removeGuestPassword(values.current),
  },
};

function PasswordDialog({ mode, onClose, onDone }) {
  const dialog = PASSWORD_DIALOGS[mode];
  const [values, setValues] = useState({ current: '', password: '', repeat: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event) => {
    event?.preventDefault();
    setError('');
    if (dialog.fields.includes('password')) {
      if (values.password.length < 6) return setError('Use at least 6 characters.');
      if (values.password !== values.repeat) return setError('The two new passwords are different.');
    }
    setBusy(true);
    try {
      onDone(await dialog.submit(values));
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={dialog.title}
      onClose={onClose}
      footer={<>
        <Button tone="ghost" onClick={onClose}>Cancel</Button>
        <Button tone={dialog.danger ? 'danger' : 'primary'} onClick={submit} busy={busy}>{dialog.action}</Button>
      </>}
    >
      <form onSubmit={submit} className="space-y-4">
        <input type="text" name="username" value="PKG Shelf" autoComplete="username" readOnly tabIndex={-1} aria-hidden="true" className="sr-only" />
        {dialog.fields.map((field, index) => (
          <label key={field} className="block space-y-1.5">
            <span className="text-xs font-semibold text-zinc-300">{(dialog.labels || FIELD_LABELS)[field]}</span>
            <input
              className={`${inputClass} !font-sans`}
              type="password"
              autoComplete={field === 'current' ? 'current-password' : 'new-password'}
              autoFocus={index === 0}
              value={values[field]}
              onChange={(event) => setValues((current) => ({ ...current, [field]: event.target.value }))}
            />
          </label>
        ))}
        <p className="text-xs text-zinc-500 leading-relaxed">{dialog.note}</p>
        {error && <Banner tone="rose">{error}</Banner>}
        <button type="submit" hidden aria-hidden="true" />
      </form>
    </Modal>
  );
}

function PasswordSettings() {
  const { toast } = useApp();
  const [enabled, setEnabled] = useState(null);
  const [guestEnabled, setGuestEnabled] = useState(false);
  const [dialog, setDialog] = useState(null);
  useEffect(() => {
    api.auth().then((state) => {
      setEnabled(state.enabled);
      setGuestEnabled(Boolean(state.guestEnabled));
    }).catch(() => {});
  }, []);
  const done = (message) => (result) => {
    setEnabled(result.enabled);
    setGuestEnabled(Boolean(result.guestEnabled));
    setDialog(null);
    toast(message, 'success');
  };
  const MESSAGES = {
    set: 'Password set. Other browsers will ask for it.',
    change: 'Password changed. Other browsers were signed out.',
    remove: 'Password removed.',
    'guest-set': 'Guest password set. Guests can browse and download.',
    'guest-change': 'Guest password changed. Guests were signed out.',
    'guest-remove': 'Guest password removed.',
  };
  const signOut = async () => {
    await api.logout().catch(() => {});
    locked();
  };
  if (enabled === null) return null;
  return (
    <>
    <section className="space-y-4">
      <SectionHeading tone="zinc">Password</SectionHeading>
      <div className="rounded bg-ps-card border border-white/10 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold text-white flex items-center gap-2">
            <Led tone={enabled ? 'online' : 'offline'} />{enabled ? 'Password on' : 'No password'}
          </div>
          <div className="text-xs text-zinc-500 mt-0.5 leading-relaxed">
            {enabled ? 'New browsers and devices ask for it once.' : 'Anyone who can open PKG Shelf can use it. Set a password to ask for one.'}
          </div>
        </div>
        <div className="flex flex-wrap gap-2.5 shrink-0">
          {enabled ? (
            <>
              <Button icon="lock" onClick={() => setDialog('change')}>Change</Button>
              <Button tone="danger" onClick={() => setDialog('remove')}>Remove</Button>
              <Button icon="logout" onClick={signOut}>Sign out</Button>
            </>
          ) : (
            <Button tone="primary" icon="lock" className="font-bold" onClick={() => setDialog('set')}>Set password</Button>
          )}
        </div>
      </div>
    </section>
    <section className="space-y-4">
      <SectionHeading tone="zinc">Guest access</SectionHeading>
      <div className="rounded bg-ps-card border border-white/10 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold text-white flex items-center gap-2">
            <Led tone={guestEnabled ? 'online' : 'offline'} />{guestEnabled ? 'Guest password on' : 'No guest password'}
          </div>
          <div className="text-xs text-zinc-500 mt-0.5 leading-relaxed">
            {!enabled ? 'Set your own password first. Then a guest password lets others browse the library and download packages.'
              : guestEnabled ? 'Guests sign in with it on the same screen. They can browse the library and download packages, nothing about your consoles.'
              : 'A second password for others: they can browse the library and download packages, but not see or use your consoles.'}
          </div>
        </div>
        {enabled && (
          <div className="flex flex-wrap gap-2.5 shrink-0">
            {guestEnabled ? (
              <>
                <Button icon="lock" onClick={() => setDialog('guest-change')}>Change</Button>
                <Button tone="danger" onClick={() => setDialog('guest-remove')}>Remove</Button>
              </>
            ) : (
              <Button tone="primary" icon="lock" className="font-bold" onClick={() => setDialog('guest-set')}>Set guest password</Button>
            )}
          </div>
        )}
      </div>
    </section>
    {dialog && <PasswordDialog mode={dialog} onClose={() => setDialog(null)} onDone={done(MESSAGES[dialog])} />}
    </>
  );
}

// What a guest sees in Settings: who they are, signing out, installing the app.
function GuestSettings() {
  const signOut = async () => {
    await api.logout().catch(() => {});
    locked();
  };
  return (
    <div className="max-w-4xl mx-auto space-y-8">
      <div className="border-b border-white/10 pb-5">
        <h2 className="font-dot text-3xl sm:text-4xl uppercase text-white leading-none">Settings</h2>
      </div>
      <section className="space-y-4">
        <SectionHeading tone="zinc">Access</SectionHeading>
        <div className="rounded bg-ps-card border border-white/10 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="text-sm font-semibold text-white flex items-center gap-2"><Led tone="idle" />Signed in as a guest</div>
            <div className="text-xs text-zinc-500 mt-0.5 leading-relaxed">You can browse the library and download packages. Consoles and installs are for the owner.</div>
          </div>
          <Button icon="logout" onClick={signOut} className="shrink-0">Sign out</Button>
        </div>
      </section>
      <InstallApp />
    </div>
  );
}

export default function SettingsView() {
  const { meta, settings, library, saveSettings, rescan, toast } = useApp();
  const [draft, setDraft] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const [showProblems, setShowProblems] = useState(false);
  const { guest } = useAuth();
  const scan = library.scan;

  const addFolder = async (folder) => {
    const value = (folder ?? draft).trim();
    if (!value) return;
    if (settings.libraryPaths.includes(value)) {
      toast('That folder is already in the library', 'info');
      return;
    }
    const saved = await saveSettings({ libraryPaths: [...settings.libraryPaths, value] });
    if (saved) {
      setDraft('');
      toast('Folder added. Scanning…', 'success');
    }
  };
  const removeFolder = (folder) => saveSettings({ libraryPaths: settings.libraryPaths.filter((entry) => entry !== folder) });

  if (guest) return <GuestSettings />;

  return (
    <div className="max-w-4xl mx-auto space-y-8">
      <div className="border-b border-white/10 pb-5">
        <h2 className="font-dot text-3xl sm:text-4xl uppercase text-white leading-none">Settings</h2>
      </div>

      <section className="space-y-4">
        <SectionHeading count={settings.libraryPaths.length} tone="blue">Library folders</SectionHeading>
        <p className="text-sm text-zinc-400 leading-relaxed">
          PKG Shelf looks for PlayStation (<span className="font-mono text-zinc-300">.pkg</span>) and Nintendo Switch (<span className="font-mono text-zinc-300">.nsp .nsz .xci .xcz</span>) packages in these folders and everything below them. Files are only read, never changed.
        </p>

        <div className="space-y-2.5">
          {settings.libraryPaths.length === 0 && (
            <div className="rounded border border-dashed border-white/15 p-6 text-center text-sm text-zinc-500">No folders yet. Add the first one below.</div>
          )}
          {settings.libraryPaths.map((folder) => {
            const root = library.roots.find((entry) => entry.path === folder);
            const missing = root && root.exists === false;
            return (
              <div key={folder} className="rounded p-4 bg-ps-card border border-white/10 flex items-center gap-4">
                <div className={`w-11 h-11 rounded border flex items-center justify-center shrink-0 ${missing ? 'bg-amber-500/10 border-amber-500/30 text-amber-300' : 'bg-[#0095ff]/10 border-[#0095ff]/30 text-[#0095ff]'}`}>
                  <Icon name={missing ? 'warning' : 'folder'} className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-sm text-white truncate" title={folder}>{folder}</div>
                  <div className="flex items-center gap-2 mt-1 text-xs">
                    <Led tone={missing ? 'busy' : 'online'} />
                    <span className={missing ? 'text-amber-300' : 'text-zinc-400'}>
                      {missing ? 'Folder is missing or not mounted. Its packages stay listed until it returns.' : root ? plural(root.packages, 'package') : 'Waiting for first scan'}
                    </span>
                  </div>
                </div>
                <Button size="sm" tone="danger" icon="trash" onClick={() => removeFolder(folder)}><span className="hidden sm:inline">Remove</span></Button>
              </div>
            );
          })}
        </div>

        <form className="flex flex-col sm:flex-row gap-2.5" onSubmit={(event) => { event.preventDefault(); void addFolder(); }}>
          <input className={`${inputClass} flex-1`} value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={meta?.platform === 'win32' ? 'D:\\Games\\PS5' : '/mnt/games/pkg'} spellCheck={false} autoCapitalize="off" autoCorrect="off" aria-label="Folder path" />
          <div className="flex gap-2.5">
            <Button icon="folder" onClick={() => setBrowsing(true)} className="flex-1 sm:flex-none">Browse</Button>
            <Button tone="primary" icon="plus" type="submit" disabled={!draft.trim()} className="flex-1 sm:flex-none font-bold">Add folder</Button>
          </div>
        </form>
      </section>

      <section className="space-y-4">
        <SectionHeading tone="zinc">Scanning</SectionHeading>
        <div className="rounded bg-ps-card border border-white/10 divide-y divide-dotted divide-white/10">
          <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold text-white">Look for new packages</div>
              <div className="text-xs text-zinc-500 mt-0.5">Unchanged files are skipped, so repeat scans are quick.</div>
            </div>
            <select
              value={settings.scanIntervalMinutes}
              onChange={(event) => saveSettings({ scanIntervalMinutes: Number(event.target.value) })}
              className="bg-ps-field border border-white/10 rounded px-3 py-2 text-sm text-white cursor-pointer"
              aria-label="Scan interval"
            >
              {(meta?.scanIntervals || [0, 5, 10, 30, 60]).map((minutes) => <option key={minutes} value={minutes}>{INTERVAL_LABEL[minutes] || `Every ${minutes} minutes`}</option>)}
            </select>
          </div>
          <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              {scan.scanning ? <DotLoader className="text-[#0095ff] shrink-0" style={{ width: '1.1rem', height: '1.1rem' }} /> : <Led tone="online" />}
              <div className="min-w-0">
                <div className="text-sm font-semibold text-white">
                  {scan.scanning ? (scan.phase === 'parsing' ? `Reading packages ${scan.done}/${scan.total}` : 'Scanning folders…') : `${plural(library.packages.length, 'package')} on the shelf`}
                </div>
                <div className="text-xs text-zinc-500 mt-0.5 truncate">
                  {scan.scanning ? scan.current : scan.finishedAt ? `Last scan ${timeAgo(scan.finishedAt)}` : 'Not scanned yet'}
                </div>
              </div>
            </div>
            <Button onClick={rescan} disabled={scan.scanning}>
              <Icon name="refresh" className={`w-4 h-4 ${scan.scanning ? 'animate-spin' : ''}`} />
              {scan.scanning ? 'Scanning...' : 'Rescan now'}
            </Button>
          </div>
          {library.problems.length > 0 && (
            <div className="p-4 sm:p-5">
              <button type="button" onClick={() => setShowProblems((value) => !value)} className="flex items-center gap-2.5 text-sm text-amber-300 font-semibold cursor-pointer">
                <Icon name="warning" className="w-4 h-4" />
                {plural(library.problems.length, 'file')} could not be read
                <Icon name="chevron" className={`w-3.5 h-3.5 transition-transform ${showProblems ? 'rotate-180' : ''}`} />
              </button>
              {showProblems && (
                <ul className="mt-3 space-y-2">
                  {library.problems.map((problem) => (
                    <li key={problem.path} className="text-xs">
                      <div className="font-mono text-zinc-300 break-all">{problem.path}</div>
                      <div className="text-zinc-500">{problem.error}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </section>

      <section className="space-y-4">
        <SectionHeading tone="zinc">Trophies</SectionHeading>
        <div className="rounded bg-ps-card border border-white/10">
          <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold text-white">Sync trophies automatically</div>
              <div className="text-xs text-zinc-500 mt-0.5 leading-relaxed">
                Reads every online console over FTP (<span className="font-mono">ftpsrv</span>). Also syncs when a console comes online and when you open a trophy page. Only changed files are read.
              </div>
            </div>
            <select
              value={settings.trophySyncMinutes ?? 15}
              onChange={(event) => saveSettings({ trophySyncMinutes: Number(event.target.value) })}
              className="bg-ps-field border border-white/10 rounded px-3 py-2 text-sm text-white cursor-pointer shrink-0"
              aria-label="Trophy sync interval"
            >
              {(meta?.trophySyncIntervals || [0, 5, 15, 30, 60]).map((minutes) => <option key={minutes} value={minutes}>{TROPHY_INTERVAL_LABEL[minutes] || `Every ${minutes} minutes`}</option>)}
            </select>
          </div>
        </div>
      </section>

      <SwitchKeySettings />

      <GameLengthSettings />

      <PasswordSettings />

      {desktopApp ? <DesktopApp /> : <InstallApp />}

      {meta && (
        <section className="space-y-4">
          <SectionHeading tone="zinc">About</SectionHeading>
          <div className="rounded bg-ps-card border border-white/10 p-5 sm:p-6 text-sm text-zinc-300 space-y-3 leading-relaxed">
            <p><span className="font-dot text-lg uppercase text-white mr-2">PKG Shelf</span><span className="font-mono text-xs text-zinc-400">v{meta.version}</span></p>
            <p>
              A library for PS4, PS5 and Nintendo Switch packages. It installs straight to a Switch running{' '}
              <a href="https://github.com/rashevskyv/dbi" target="_blank" rel="noopener noreferrer" className="text-blue-300 hover:text-blue-200 underline underline-offset-2">DBI</a>, and to a PS5 running{' '}
              <a href={meta.parser.repo} target="_blank" rel="noopener noreferrer" className="text-blue-300 hover:text-blue-200 underline underline-offset-2">PKG Manager</a> by itsPLK. For a PS4 running GoldHEN it copies packages over FTP, to install on the console.
            </p>
            <ul className="space-y-1.5 text-xs text-zinc-400">
              <li className="flex gap-2"><Led tone="accent" className="mt-1" /><span>PlayStation packages are read with PKG Manager's own parser (<span className="font-mono">pkg_parser.c</span>, v{meta.parser.version} @ <span className="font-mono">{meta.parser.commit.slice(0, 7)}</span>) compiled to WebAssembly.</span></li>
              <li className="flex gap-2"><Led tone="accent" className="mt-1" /><span>PS5 installs use PKG Manager's Direct Install, Switch installs DBI's FTP server: packages are streamed to the console over your network, nothing is copied to USB.</span></li>
              <li className="flex gap-2"><Led tone="accent" className="mt-1" /><span>Free software under the GNU GPL v3.</span></li>
            </ul>
          </div>
        </section>
      )}

      {browsing && <FolderBrowser start={draft.trim()} onClose={() => setBrowsing(false)} onPick={(folder) => { setBrowsing(false); void addFolder(folder); }} />}
    </div>
  );
}
