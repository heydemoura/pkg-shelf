import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// Palette, radius and focus treatment follow PKG Manager's web UI
// (frontend/tailwind.config.js in itsPLK/ps5-pkg-manager); the dot-matrix layer
// adds the display typeface and LED colours on top.
/** @type {import('tailwindcss').Config} */
export default {
  content: [path.join(here, 'index.html'), path.join(here, 'src/**/*.{js,jsx}')],
  theme: {
    extend: {
      colors: {
        'ps-blue': '#0070d1',
        'ps-blue-light': '#0095ff',
        'ps-black': '#0a0a0f',
        'ps-surface': '#12131a',
        'ps-card': '#141520',
        'ps-card-hover': '#171824',
        'ps-field': '#161722',
      },
      fontFamily: {
        sans: ['"Inter Variable"', 'Inter', '-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', 'Roboto', 'sans-serif'],
        mono: ['"JetBrains Mono Variable"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
        dot: ['"Doto Variable"', '"JetBrains Mono Variable"', 'ui-monospace', 'monospace'],
      },
      borderRadius: {
        DEFAULT: '2px', none: '0px', sm: '2px', md: '2px', lg: '2px', xl: '2px', '2xl': '2px', '3xl': '2px', full: '9999px',
      },
      keyframes: {
        'led-pulse': { '0%, 100%': { opacity: '1' }, '50%': { opacity: '0.35' } },
        'dot-chase': { '0%, 100%': { opacity: '0.18' }, '35%': { opacity: '1' } },
        'toast-in': { from: { opacity: '0', transform: 'translateY(-8px)' }, to: { opacity: '1', transform: 'translateY(0)' } },
        'fade-in': { from: { opacity: '0' }, to: { opacity: '1' } },
        'sheet-in': { from: { opacity: '0', transform: 'translateY(12px)' }, to: { opacity: '1', transform: 'translateY(0)' } },
        'march': { from: { backgroundPosition: '0 0' }, to: { backgroundPosition: 'var(--pitch, 8px) 0' } },
      },
      animation: {
        'led-pulse': 'led-pulse 1.4s ease-in-out infinite',
        'toast-in': 'toast-in 180ms ease-out',
        'fade-in': 'fade-in 160ms ease-out',
        'sheet-in': 'sheet-in 180ms ease-out',
      },
    },
  },
  plugins: [],
};
