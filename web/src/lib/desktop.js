// The desktop app (desktop/main.mjs) exposes this to its window through
// desktop/preload.cjs; in a browser it is null.
export const desktopApp = typeof window !== 'undefined' ? window.pkgShelfApp || null : null;
