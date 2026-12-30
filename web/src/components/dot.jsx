// Dot-matrix building blocks: LED lamps, dotted meters, the 3x3 loader and
// bitmap glyphs drawn as lit dots.
import React, { useLayoutEffect, useRef, useState } from 'react';

const LED_COLORS = {
  online: '#34d399', offline: '#52525b', busy: '#fbbf24', error: '#fb7185', accent: '#0095ff', idle: '#a1a1aa',
};

export function Led({ tone = 'online', pulse = false, className = '', title }) {
  return (
    <span
      title={title}
      className={`led ${tone === 'offline' ? 'led-off' : ''} ${pulse ? 'animate-led-pulse' : ''} ${className}`}
      style={{ color: LED_COLORS[tone] || tone }}
    />
  );
}

export function DotLoader({ className = '', style }) {
  return (
    <span className={`dot-loader ${className}`} style={style} role="status" aria-label="Loading">
      <i /><i /><i /><i /><i /><i /><i /><i /><i />
    </span>
  );
}

// A meter made of LED dots. `value` is 0-100; null/undefined marches (indeterminate).
// The fill always ends on a whole dot column, and the leading column blinks while
// `active`.
export function DotMeter({ value, rows = 1, pitch = 8, color = '#0095ff', active = false, className = '', label }) {
  const ref = useRef(null);
  const [columns, setColumns] = useState(0);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const measure = () => setColumns(Math.max(1, Math.floor(element.clientWidth / pitch)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [pitch]);

  const indeterminate = value === null || value === undefined;
  const clamped = Math.min(100, Math.max(0, Number(value) || 0));
  const lit = indeterminate ? 0 : clamped >= 100 ? columns : Math.min(columns - 1, Math.floor((clamped / 100) * columns));
  const showHead = active && !indeterminate && clamped < 100 && columns > 0;
  const style = { '--pitch': `${pitch}px`, '--dot': `${(pitch * 0.33).toFixed(2)}px`, '--rows': rows, '--led': color, width: columns ? columns * pitch : undefined };

  return (
    <div
      ref={ref}
      className={`w-full ${className}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : Math.floor(clamped)}
    >
      <div className={`dot-meter ${indeterminate ? 'dot-meter-indeterminate' : ''}`} style={style}>
        {!indeterminate && <div className="dot-meter-fill" style={{ width: lit * pitch }} />}
        {showHead && <div className="dot-meter-head" style={{ left: lit * pitch }} />}
      </div>
    </div>
  );
}

// ---- bitmap glyphs -----------------------------------------------------------
export const GLYPHS = {
  trophies: [
    'X.XXX.X',
    'XXXXXXX',
    'X.XXX.X',
    '.XXXXX.',
    '...X...',
    '..XXX..',
    '.XXXXX.',
  ],
  logo: [
    '.........',
    'XX....XX.',
    'XX.XX.XX.',
    'XX.XX.XX.',
    'XX.XX.XX.',
    'XX.XX.XX.',
    '.........',
    'XXXXXXXXX',
    '.........',
  ],
  library: [
    'X.X.XX.',
    'X.X.XX.',
    'X.X.XX.',
    'XXXXXXX',
    '.XX.X.X',
    '.XX.X.X',
    'XXXXXXX',
  ],
  installs: [
    '...X...',
    '...X...',
    '.X.X.X.',
    '..XXX..',
    '...X...',
    'X.....X',
    'XXXXXXX',
  ],
  consoles: [
    '.......',
    '.XX.XX.',
    'XXXXXXX',
    'X.XXX.X',
    'XXXXXXX',
    'XX...XX',
    '.......',
  ],
  ps4: [
    '.......',
    '.XXXXX.',
    'XX...XX',
    'X.XXX.X',
    'XXXXXXX',
    'XX...XX',
    'X.....X',
  ],
  switch: [
    '.......',
    'X.XXX.X',
    'X.X.X.X',
    'X.X.X.X',
    'X.XXX.X',
    'X.....X',
    '.......',
  ],
  settings: [
    '..X.X..',
    '.XXXXX.',
    'XXX.XXX',
    '.X...X.',
    'XXX.XXX',
    '.XXXXX.',
    '..X.X..',
  ],
  search: [
    '.XXX...',
    'X...X..',
    'X...X..',
    'X...X..',
    '.XXX...',
    '....XX.',
    '.....XX',
  ],
  folder: [
    '.......',
    'XXX....',
    'XXXXXXX',
    'X.....X',
    'X.....X',
    'XXXXXXX',
    '.......',
  ],
  check: [
    '.......',
    '......X',
    '.....X.',
    'X...X..',
    '.X.X...',
    '..X....',
    '.......',
  ],
  cross: [
    '.......',
    '.X...X.',
    '..X.X..',
    '...X...',
    '..X.X..',
    '.X...X.',
    '.......',
  ],
  menu: [
    'XXXXXXX',
    '.......',
    '.......',
    'XXXXXXX',
    '.......',
    '.......',
    'XXXXXXX',
  ],
  close: [
    'X.....X',
    '.X...X.',
    '..X.X..',
    '...X...',
    '..X.X..',
    '.X...X.',
    'X.....X',
  ],
  alert: [
    '...X...',
    '...X...',
    '...X...',
    '...X...',
    '.......',
    '...X...',
    '.......',
  ],
  plug: [
    '.X...X.',
    '.X...X.',
    'XXXXXXX',
    'XXXXXXX',
    '.XXXXX.',
    '...X...',
    '...X...',
  ],
};

// Draws a glyph as lit dots. `cell` is the dot pitch in px; `showOff` also draws
// the unlit dots, like a small LED panel.
export function DotGlyph({ name, rows, cell = 3, color = 'currentColor', showOff = false, offColor = 'rgba(255,255,255,0.09)', className = '', glow = false }) {
  const bitmap = rows || GLYPHS[name] || GLYPHS.alert;
  const height = bitmap.length;
  const width = bitmap[0].length;
  const radius = cell * 0.36;
  const dots = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const on = bitmap[y][x] === 'X';
      if (!on && !showOff) continue;
      dots.push(<circle key={`${x}-${y}`} cx={x * cell + cell / 2} cy={y * cell + cell / 2} r={radius} fill={on ? color : offColor} />);
    }
  }
  return (
    <svg
      className={className}
      width={width * cell}
      height={height * cell}
      viewBox={`0 0 ${width * cell} ${height * cell}`}
      aria-hidden="true"
      style={glow ? { filter: `drop-shadow(0 0 ${cell * 0.6}px ${color === 'currentColor' ? 'rgba(0,149,255,0.7)' : color})` } : undefined}
    >
      {dots}
    </svg>
  );
}

export function SectionHeading({ children, count, tone = 'blue', action = null, className = '' }) {
  const tones = {
    blue: 'bg-blue-500/20 text-blue-300 border-blue-500/30',
    purple: 'bg-purple-500/20 text-purple-300 border-purple-500/30',
    emerald: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30',
    zinc: 'bg-white/10 text-zinc-300 border-white/20',
    amber: 'bg-amber-500/20 text-amber-300 border-amber-500/30',
  };
  return (
    <div className={`flex items-center gap-3 ${className}`}>
      <h3 className="dot-heading flex-1 min-w-0">
        <span className="font-dot text-lg sm:text-xl uppercase text-white whitespace-nowrap">{children}</span>
        {count !== undefined && count !== null && (
          <span className={`text-xs px-2 py-0.5 rounded border font-bold whitespace-nowrap ${tones[tone] || tones.blue}`}>{count}</span>
        )}
      </h3>
      {action}
    </div>
  );
}
