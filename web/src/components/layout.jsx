// App chrome: PKG Manager's header bar, re-lit with dot-matrix navigation and a
// target-console selector. Phones and tablets get the navigation as a menu.
import React, { useEffect, useRef, useState } from 'react';
import { useApp } from '../lib/store.jsx';
import { useAuth } from '../lib/auth.jsx';
import { Link, useRouter } from '../lib/router.jsx';
import { formatBytes, isPs4, isSwitch } from '../lib/format.js';
import { DotGlyph, DotMeter, Led } from './dot.jsx';
import { Icon } from './ui.jsx';

// `guest`: also shown to guests (see lib/auth.jsx).
export const NAV = [
  { to: '/', label: 'Library', glyph: 'library', guest: true, match: (path) => path === '/' || path.startsWith('/title/') },
  { to: '/installs', label: 'Installs', glyph: 'installs', match: (path) => path.startsWith('/installs') },
  { to: '/trophies', label: 'Trophies', glyph: 'trophies', match: (path) => path.startsWith('/trophies') },
  { to: '/consoles', label: 'Consoles', glyph: 'consoles', match: (path) => path.startsWith('/consoles') },
  { to: '/settings', label: 'Settings', glyph: 'settings', guest: true, match: (path) => path.startsWith('/settings') },
];

function useNav() {
  const { guest } = useAuth();
  return guest ? NAV.filter((item) => item.guest) : NAV;
}

export function consoleTone(console_) {
  if (!console_) return 'offline';
  if (console_.status?.state === 'unknown') return 'busy';
  if (console_.status?.online && console_.status.supported === false) return 'busy';
  return console_.status?.online ? 'online' : 'offline';
}

function useInstallSummary() {
  const { pendingInstalls } = useApp();
  const active = pendingInstalls.filter((job) => job.state !== 'queued');
  const installing = active.filter((job) => job.state === 'installing');
  const percent = installing.length
    ? installing.reduce((sum, job) => sum + (Number(job.progress) || 0), 0) / installing.length
    : null;
  return { count: pendingInstalls.length, active: active.length, percent };
}

export function ConsolePicker({ compact = false }) {
  const { consoles, target, setTargetId } = useApp();
  const { navigate } = useRouter();
  const [open, setOpen] = useState(false);
  const root = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const close = (event) => { if (!root.current?.contains(event.target)) setOpen(false); };
    const onKey = (event) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!consoles.length) {
    return (
      <Link to="/consoles?add=1" className="ps5-focus-item h-11 px-3 rounded bg-[#0095ff]/15 border border-[#0095ff]/40 text-xs font-bold text-blue-200 flex items-center gap-2 whitespace-nowrap">
        <Icon name="plus" className="w-3.5 h-3.5" />
        <span>{compact ? 'Console' : 'Add console'}</span>
      </Link>
    );
  }

  const storage = target?.status?.storage?.internal || target?.status?.storage;
  const usedPercent = storage?.total ? Math.min(100, (Number(storage.used ?? storage.total - storage.free) / storage.total) * 100) : null;

  return (
    // Compact: the list hangs from the header itself, so it stays on a narrow screen.
    <div ref={root} className={compact ? '' : 'relative'}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="Target console for installs"
        className={`ps5-focus-item h-11 flex items-center gap-2.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded text-left cursor-pointer ${compact ? 'px-2.5 max-w-[46vw]' : 'px-3 min-w-[230px] max-w-[300px]'}`}
      >
        <Led tone={consoleTone(target)} pulse={target?.status?.state === 'unknown'} />
        <div className="flex flex-col min-w-0 flex-1">
          <span className="text-xs font-bold text-white truncate leading-tight">{target?.name}</span>
          {!compact && (
            target?.status?.online && storage ? (
              <>
                <span className="font-mono text-[10px] text-zinc-400 whitespace-nowrap leading-tight mt-0.5">{formatBytes(storage.free)} free <span className="text-zinc-600">/ {formatBytes(storage.total)}</span></span>
                <DotMeter value={usedPercent} pitch={5} className="mt-1" label="Internal storage used" />
              </>
            ) : (
              <span className="font-mono text-[10px] text-zinc-500 leading-tight mt-0.5">{target?.status?.state === 'unknown' ? 'checking…' : target?.status?.online ? (isPs4(target) ? 'FTP is ready' : 'DBI is ready') : isSwitch(target) ? 'DBI is not open' : 'offline'}</span>
            )
          )}
        </div>
        <Icon name="chevron" className={`w-3.5 h-3.5 text-zinc-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div role="listbox" className={`absolute ${compact ? 'right-4 top-full' : 'right-0'} mt-2 w-72 max-w-[calc(100vw-2rem)] z-40 bg-ps-card border border-white/15 rounded shadow-2xl animate-fade-in`}>
          <div className="px-3.5 pt-3 pb-2 font-dot text-sm uppercase text-zinc-400">Install target</div>
          <div className="max-h-[50vh] overflow-y-auto">
            {consoles.map((entry) => {
              const selected = entry.id === target?.id;
              const free = entry.status?.storage?.internal?.free ?? entry.status?.storage?.free;
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => { setTargetId(entry.id); setOpen(false); }}
                  className={`w-full px-3.5 py-2.5 flex items-center gap-3 text-left cursor-pointer border-l-2 ${selected ? 'bg-blue-500/15 border-[#0095ff]' : 'border-transparent hover:bg-white/5'}`}
                >
                  <Led tone={consoleTone(entry)} />
                  <span className="flex-1 min-w-0">
                    <span className="block text-sm font-semibold text-white truncate">{entry.name}</span>
                    <span className="block font-mono text-[11px] text-zinc-500 truncate">
                      {entry.host}{entry.status?.online ? (free ? ` · ${formatBytes(free)} free` : isSwitch(entry) ? ' · DBI is ready' : isPs4(entry) ? ' · FTP is ready' : '') : entry.status?.state === 'unknown' ? ' · checking…' : ' · offline'}
                    </span>
                  </span>
                  {selected && <Icon name="check" className="w-4 h-4 text-[#0095ff]" />}
                </button>
              );
            })}
          </div>
          <button type="button" onClick={() => { setOpen(false); navigate('/consoles'); }} className="w-full px-3.5 py-2.5 border-t border-white/10 text-xs font-semibold text-zinc-300 hover:text-white hover:bg-white/5 text-left cursor-pointer flex items-center gap-2">
            <Icon name="edit" className="w-3.5 h-3.5" />
            Manage consoles
          </button>
        </div>
      )}
    </div>
  );
}

// The bar holds every page name from `xl` (1280 px) up; below that they move into the menu.
const WIDE = '(min-width: 1280px)';

function InstallCount({ summary }) {
  if (!summary.count) return null;
  return (
    <span className="flex items-center gap-1.5 pl-1">
      <span className="bg-blue-600 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full leading-none">{summary.count}</span>
      {summary.percent !== null && <span className="font-mono text-[11px] text-blue-200">{Math.floor(summary.percent)}%</span>}
    </span>
  );
}

// Fills the screen under the bar on phones, a panel on the right on tablets.
// Rendered inside the header, so both are as tall as what the bar leaves free.
function MenuOverlay({ nav, path, summary, onClose }) {
  const under = 'absolute top-full h-[calc(100dvh-100%)]';
  return (
    <div className="xl:hidden">
      <div className={`${under} inset-x-0 bg-black/70 animate-fade-in`} onClick={onClose} aria-hidden="true" />
      <nav id="main-menu" aria-label="Main" className={`${under} right-0 w-full sm:w-96 overflow-y-auto overscroll-contain bg-ps-surface sm:border-l border-white/15 px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] flex flex-col gap-1 animate-fade-in`}>
        {nav.map((item) => {
          const active = item.match(path);
          return (
            <Link
              key={item.to}
              to={item.to}
              onClick={onClose}
              aria-current={active ? 'page' : undefined}
              className={`ps5-focus-item shrink-0 min-h-[3.75rem] px-4 rounded flex items-center gap-4 border transition-colors ${active ? 'bg-white/10 border-white/20 text-white' : 'border-transparent text-zinc-300 hover:text-white hover:bg-white/5 active:bg-white/10'}`}
            >
              <DotGlyph name={item.glyph} cell={3.6} color={active ? '#0095ff' : 'currentColor'} glow={active} />
              <span className="font-dot text-xl uppercase leading-none flex-1">{item.label}</span>
              {item.to === '/installs' && <InstallCount summary={summary} />}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}

export function Header() {
  const { path } = useRouter();
  const summary = useInstallSummary();
  const { guest } = useAuth();
  const nav = useNav();
  const queued = guest ? 0 : summary.count;
  const [menuOpen, setMenuOpen] = useState(false);
  const header = useRef(null);
  const menuButton = useRef(null);
  const closeMenu = () => setMenuOpen(false);

  // Also covers the browser's back button.
  useEffect(() => { setMenuOpen(false); }, [path]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      setMenuOpen(false);
      menuButton.current?.focus();
    };
    // Tabbing out of the header would land on the page hidden behind the menu.
    const onFocus = (event) => { if (!header.current?.contains(event.target)) setMenuOpen(false); };
    const wide = window.matchMedia(WIDE);
    const onWide = () => { if (wide.matches) setMenuOpen(false); };
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocus);
    wide.addEventListener('change', onWide);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocus);
      wide.removeEventListener('change', onWide);
    };
  }, [menuOpen]);

  return (
    <header ref={header} className="border-b border-white/10 bg-ps-surface px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-6 sticky top-0 z-30">
      <div className="w-full flex items-center justify-between gap-3 sm:gap-4">
        <Link to="/" onClick={closeMenu} aria-label="PKG Shelf" className="flex items-center gap-3 shrink-0 rounded">
          <div className="w-10 h-10 rounded bg-[#0095ff] flex items-center justify-center border border-white/20 shrink-0">
            <DotGlyph name="logo" cell={3.4} color="#ffffff" />
          </div>
          {/* On a phone the target console needs the room more than the name does. */}
          <span className={`${guest ? 'hidden min-[360px]:inline' : 'hidden min-[480px]:inline'} font-dot text-xl sm:text-2xl uppercase text-white leading-none whitespace-nowrap`}>PKG Shelf</span>
        </Link>

        <nav className="hidden xl:flex items-center gap-2" aria-label="Main">
          {nav.map((item) => {
            const active = item.match(path);
            return (
              <Link
                key={item.to}
                to={item.to}
                aria-current={active ? 'page' : undefined}
                className={`ps5-focus-item px-3 py-2 rounded flex items-center gap-2 border transition-colors ${active ? 'bg-white/10 border-white/20 text-white' : 'border-transparent text-zinc-400 hover:text-white hover:bg-white/5'}`}
              >
                <DotGlyph name={item.glyph} cell={2.4} color={active ? '#0095ff' : 'currentColor'} glow={active} />
                <span className="font-dot text-[15px] uppercase leading-none">{item.label}</span>
                {item.to === '/installs' && <InstallCount summary={summary} />}
              </Link>
            );
          })}
        </nav>

        <div className="flex items-center gap-2.5 min-w-0">
          {guest ? (
            <span className="h-11 px-3 rounded border border-white/15 bg-white/5 text-xs font-bold text-zinc-200 flex items-center gap-2 whitespace-nowrap" title="Signed in with the guest password: browsing and downloads only">
              <Led tone="idle" />Guest
            </span>
          ) : (
            <div className="min-w-0" onClickCapture={closeMenu}>
              <div className="hidden sm:block"><ConsolePicker /></div>
              <div className="sm:hidden"><ConsolePicker compact /></div>
            </div>
          )}
          <button
            ref={menuButton}
            type="button"
            onClick={() => setMenuOpen((value) => !value)}
            aria-expanded={menuOpen}
            aria-controls="main-menu"
            aria-label={`${menuOpen ? 'Close menu' : 'Menu'}${queued ? `, ${queued} ${queued === 1 ? 'install' : 'installs'} in the queue` : ''}`}
            className={`xl:hidden ps5-focus-item relative w-11 h-11 rounded border flex items-center justify-center shrink-0 cursor-pointer transition-colors ${menuOpen ? 'bg-white/15 border-white/25 text-white' : 'bg-white/5 hover:bg-white/10 border-white/10 text-zinc-200'}`}
          >
            <DotGlyph name={menuOpen ? 'close' : 'menu'} cell={3} />
            {!menuOpen && queued > 0 && (
              <span className="absolute -top-1.5 -right-1.5 bg-blue-600 text-white text-[10px] font-bold min-w-[18px] h-[18px] px-1 rounded-full flex items-center justify-center leading-none">{queued}</span>
            )}
          </button>
        </div>
      </div>
      {menuOpen && <MenuOverlay nav={nav} path={path} summary={summary} onClose={closeMenu} />}
    </header>
  );
}

export function Footer() {
  const { meta } = useApp();
  if (!meta) return null;
  return (
    <footer className="w-full pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] px-4 text-center text-[11px] text-zinc-600 border-t border-white/5 select-none">
      <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
        <span>PKG Shelf v{meta.version}</span>
        <span className="text-zinc-700 hidden sm:inline">&bull;</span>
        <span>
          Metadata parser and direct install by{' '}
          <a href={meta.parser.repo} target="_blank" rel="noopener noreferrer" className="text-zinc-500 hover:text-zinc-400 underline underline-offset-2">PKG Manager</a>
          {' '}v{meta.parser.version} ({meta.parser.commit.slice(0, 7)})
        </span>
      </div>
    </footer>
  );
}
