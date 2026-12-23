// Shared interface pieces in PKG Manager's visual language: square 2px corners,
// white focus frame, translucent white surfaces.
import React, { useEffect, useRef, useState } from 'react';
import { DotGlyph, Led } from './dot.jsx';
import { downloadUrl, iconUrl } from '../lib/api.js';
import { formatBytes } from '../lib/format.js';

// ---- stroke icons (same drawing style as PKG Manager's inline SVGs) -----------
const ICON_PATHS = {
  download: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" /></>,
  refresh: <><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" /><path d="M16 21h5v-5" /></>,
  search: <><circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></>,
  sort: <path d="M3 6h18M6 12h12M10 18h4" />,
  fileDown: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="12" y1="12" x2="12" y2="18" /><polyline points="9 15 12 18 15 15" /></>,
  lock: <><rect x="3" y="11" width="18" height="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></>,
  logout: <><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></>,
  check: <polyline points="20 6 9 17 4 12" />,
  close: <><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></>,
  retry: <><polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" /></>,
  plus: <><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></>,
  trash: <><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></>,
  edit: <><path d="M12 20h9" /><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" /></>,
  external: <><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /><polyline points="15 3 21 3 21 9" /><line x1="10" y1="14" x2="21" y2="3" /></>,
  chevron: <polyline points="6 9 12 15 18 9" />,
  chevronRight: <polyline points="9 6 15 12 9 18" />,
  warning: <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />,
  info: <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />,
  folder: <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />,
  target: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="4" /><circle cx="12" cy="12" r="0.6" /></>,
  up: <><line x1="12" y1="19" x2="12" y2="5" /><polyline points="5 12 12 5 19 12" /></>,
};

export function Icon({ name, className = 'w-4 h-4', strokeWidth = 2 }) {
  return (
    <svg className={`${className} shrink-0`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON_PATHS[name]}
    </svg>
  );
}

// ---- buttons -----------------------------------------------------------------
const BUTTON_TONES = {
  neutral: 'bg-white/10 hover:bg-white/15 border border-white/10 text-zinc-100',
  ghost: 'bg-white/5 hover:bg-white/10 border border-white/10 text-zinc-200',
  primary: 'bg-blue-600 hover:bg-blue-500 border border-blue-400/30 text-white',
  accent: 'bg-[#0095ff] hover:bg-[#33aaff] border border-white/20 text-white',
  purple: 'bg-purple-600 hover:bg-purple-500 border border-purple-300/20 text-white',
  emerald: 'bg-emerald-600 hover:bg-emerald-500 border border-emerald-300/20 text-white',
  danger: 'bg-rose-500/15 hover:bg-rose-600/80 border border-rose-500/30 text-rose-200 hover:text-white',
  hero: 'bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-500 hover:to-purple-500 border border-white/10 text-white',
  disabled: 'bg-zinc-800/80 text-zinc-500 border border-white/5 cursor-not-allowed',
};
const BUTTON_SIZES = {
  sm: 'px-3 py-1.5 text-xs',
  md: 'px-4 py-2.5 text-sm',
  lg: 'px-5 py-3.5 text-base',
};

export function Button({ tone = 'neutral', size = 'md', icon, children, className = '', disabled = false, busy = false, type = 'button', ...rest }) {
  const style = disabled ? BUTTON_TONES.disabled : `${BUTTON_TONES[tone]} cursor-pointer`;
  return (
    <button
      type={type}
      disabled={disabled || busy}
      className={`ps5-focus-item rounded font-semibold transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap select-none ${BUTTON_SIZES[size]} ${style} ${busy ? 'opacity-70' : ''} ${className}`}
      {...rest}
    >
      {icon && <Icon name={icon} className={size === 'lg' ? 'w-5 h-5' : 'w-4 h-4'} />}
      {children}
    </button>
  );
}

// Saves a package file through the browser. A link, not a button, so the
// browser's own download handling (progress, pause, resume) takes over.
export function DownloadLink({ pkg, size = 'md', tone = 'ghost', label = 'Download', compact = false, className = '' }) {
  return (
    <a
      href={downloadUrl(pkg.id)}
      download={pkg.filename}
      title={`Download ${pkg.filename} (${formatBytes(pkg.file_size)})`}
      aria-label={`Download ${pkg.filename}`}
      className={`ps5-focus-item rounded font-semibold transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap select-none cursor-pointer ${BUTTON_SIZES[size]} ${BUTTON_TONES[tone]} ${className}`}
    >
      <Icon name="fileDown" className={size === 'lg' ? 'w-5 h-5' : 'w-4 h-4'} />
      {!compact && label}
    </a>
  );
}

export function IconButton({ icon, label, tone = 'neutral', className = '', ...rest }) {
  const tones = {
    neutral: 'bg-white/5 hover:bg-white/15 border-white/15 text-zinc-300 hover:text-white',
    danger: 'bg-white/5 hover:bg-rose-600/30 border-white/15 hover:border-rose-500/50 text-zinc-400 hover:text-white',
    primary: 'bg-blue-600/20 hover:bg-blue-600 border-blue-500/40 text-blue-300 hover:text-white',
  };
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={`ps5-focus-item w-10 h-10 rounded border flex items-center justify-center transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0 ${tones[tone]} ${className}`}
      {...rest}
    >
      <Icon name={icon} className={/!w-8/.test(className) ? 'w-4 h-4' : 'w-5 h-5'} strokeWidth={2.2} />
    </button>
  );
}

// An on/off switch.
export function Switch({ checked, onChange, label, disabled = false }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`ps5-focus-item relative w-12 h-7 rounded-full border transition-colors shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${checked ? 'bg-[#0095ff] border-white/30' : 'bg-white/10 border-white/15'}`}
    >
      <span className={`absolute top-[3px] left-[3px] w-5 h-5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-5' : ''}`} />
    </button>
  );
}

// ---- small labels ------------------------------------------------------------
const CHIP_TONES = {
  zinc: 'bg-white/5 text-zinc-200 border-white/10',
  blue: 'bg-blue-500/20 text-blue-300 border-blue-500/30',
  purple: 'bg-purple-500/20 text-purple-300 border-purple-500/30',
  emerald: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30',
  amber: 'bg-amber-500/20 text-amber-300 border-amber-500/30',
  rose: 'bg-rose-500/20 text-rose-300 border-rose-500/30',
  cyan: 'bg-cyan-950/70 text-cyan-200 border-cyan-700/40',
};

export function Chip({ tone = 'zinc', mono = false, children, className = '', title }) {
  return (
    <span title={title} className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium whitespace-nowrap ${mono ? 'font-mono' : 'font-semibold'} ${CHIP_TONES[tone]} ${className}`}>
      {children}
    </span>
  );
}

const PLATFORM_TONE = { PS5: 'bg-white text-black border-white', PS4: 'bg-zinc-900 text-zinc-200 border-zinc-600', Switch: 'bg-[#e60012] text-white border-[#ff5a66]' };

export function PlatformBadge({ platform, className = '' }) {
  if (!platform) return null;
  return (
    <span className={`px-2 py-0.5 rounded text-[10px] font-bold border leading-4 ${PLATFORM_TONE[platform] || PLATFORM_TONE.PS4} ${className}`}>
      {platform === 'Switch' ? 'SWITCH' : platform}
    </span>
  );
}

// ---- cover art ---------------------------------------------------------------
// Game icons are always square: the box keeps a 1:1 ratio and the art fills it.
export function Cover({ icon, title, className = '', eager = false, children }) {
  const [failed, setFailed] = useState(null);
  const src = iconUrl(icon);
  const initials = String(title || 'PKG').replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]).join('').toUpperCase() || 'PKG';
  return (
    <div className={`relative aspect-square rounded overflow-hidden bg-black/50 border border-white/10 [container-type:inline-size] ${className}`}>
      <div className="absolute inset-0 dot-grid flex items-center justify-center pointer-events-none" aria-hidden="true">
        <span className="font-dot text-zinc-600 leading-none" style={{ fontSize: 'min(38cqw, 4rem)' }}>{initials}</span>
      </div>
      {src && src !== failed && (
        <img
          src={src}
          alt={`${title || 'Package'} cover`}
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
          draggable={false}
          onError={() => setFailed(src)}
          className="absolute inset-0 w-full h-full object-cover z-10 block"
        />
      )}
      {children}
    </div>
  );
}

// ---- modal -------------------------------------------------------------------
export function Modal({ title, onClose, children, footer, wide = false }) {
  const panel = useRef(null);
  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    panel.current?.querySelector('input, select, textarea, button')?.focus();
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);
  return (
    <div className="fixed inset-0 !m-0 z-50 flex items-end sm:items-center justify-center bg-black/70 backdrop-blur-[2px] animate-fade-in p-0 sm:p-6" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`w-full ${wide ? 'sm:max-w-2xl' : 'sm:max-w-lg'} max-h-[92dvh] flex flex-col bg-ps-card border border-white/15 rounded shadow-2xl animate-sheet-in`}
      >
        <div className="flex items-center justify-between gap-4 px-5 py-4 border-b border-white/10 shrink-0">
          <h2 className="font-dot text-xl uppercase text-white truncate">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="ps5-focus-item w-8 h-8 rounded flex items-center justify-center text-zinc-400 hover:text-white bg-white/5 border border-white/10 cursor-pointer">
            <Icon name="close" />
          </button>
        </div>
        <div className="px-5 py-5 overflow-y-auto">{children}</div>
        {footer && <div className="px-5 py-4 border-t border-white/10 flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5 shrink-0 pb-[max(1rem,env(safe-area-inset-bottom))]">{footer}</div>}
      </div>
    </div>
  );
}

export function Field({ label, hint, error, children }) {
  return (
    <label className="block">
      <span className="block text-xs font-semibold text-zinc-300 uppercase tracking-wider mb-1.5">{label}</span>
      {children}
      {error ? <span className="block text-xs text-rose-300 mt-1.5">{error}</span> : hint ? <span className="block text-xs text-zinc-500 mt-1.5">{hint}</span> : null}
    </label>
  );
}

export const inputClass = 'w-full bg-ps-field border border-white/10 focus:border-white/40 rounded px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 outline-none font-mono';

// ---- feedback ----------------------------------------------------------------
const TOAST_TONES = {
  success: ['bg-emerald-900/95 border-emerald-500/50 text-emerald-100', 'online'],
  error: ['bg-rose-900/95 border-rose-500/50 text-rose-100', 'error'],
  warning: ['bg-amber-900/95 border-amber-500/50 text-amber-100', 'busy'],
  info: ['bg-blue-900/95 border-blue-500/50 text-blue-100', 'accent'],
};

export function Toasts({ toasts }) {
  return (
    <div className="fixed top-3 inset-x-3 sm:inset-x-auto sm:right-4 sm:top-4 z-[60] flex flex-col items-stretch sm:items-end gap-2 pointer-events-none" aria-live="polite">
      {toasts.map((entry) => {
        const [tone, led] = TOAST_TONES[entry.type] || TOAST_TONES.info;
        return (
          <div key={entry.id} className={`px-4 py-3 rounded border flex items-center gap-3 shadow-xl animate-toast-in sm:max-w-md ${tone}`}>
            <Led tone={led} />
            <span className="text-sm font-medium">{entry.message}</span>
          </div>
        );
      })}
    </div>
  );
}

export function Banner({ tone = 'amber', icon = 'warning', children, action = null }) {
  const tones = {
    amber: 'bg-amber-500/10 border-amber-500/30 text-amber-200',
    blue: 'bg-blue-500/10 border-blue-500/30 text-blue-200',
    rose: 'bg-rose-500/10 border-rose-500/30 text-rose-200',
  };
  return (
    <div className={`p-3.5 rounded border text-sm flex flex-col sm:flex-row sm:items-center gap-3 ${tones[tone]}`}>
      <div className="flex items-start gap-3 flex-1 min-w-0">
        <Icon name={icon} className="w-5 h-5 mt-0.5" />
        <div className="min-w-0 leading-relaxed">{children}</div>
      </div>
      {action}
    </div>
  );
}

// Large dot-matrix pictogram with a headline: used for empty screens.
export function EmptyState({ glyph, title, children, action }) {
  return (
    <div className="py-14 sm:py-20 px-6 text-center rounded border border-white/10 bg-ps-surface/40 flex flex-col items-center">
      <div className="p-4 rounded border border-white/10 bg-black/40">
        <DotGlyph name={glyph} cell={9} showOff color="#0095ff" glow />
      </div>
      <h3 className="font-dot text-2xl uppercase text-white mt-6">{title}</h3>
      <div className="text-sm text-zinc-400 max-w-md mx-auto mt-2 leading-relaxed">{children}</div>
      {action && <div className="mt-6 flex flex-wrap justify-center gap-3">{action}</div>}
    </div>
  );
}
