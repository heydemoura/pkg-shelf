// Installing PKG Shelf as an app (a PWA). Chrome, Edge and Samsung Internet
// offer it through the beforeinstallprompt event, which only fires on a
// secure (https) address. iOS Safari has no prompt: Share, Add to Home Screen.
import { useEffect, useState } from 'react';

let deferredPrompt = null;
const listeners = new Set();
const notify = () => { for (const listener of listeners) listener(); };

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault(); // kept for the Install button in Settings
    deferredPrompt = event;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    notify();
  });
}

// Production builds only: the dev server's hot reload must not be cached.
export function registerServiceWorker() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator) || !window.isSecureContext) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

export function useInstall() {
  const [, rerender] = useState(0);
  useEffect(() => {
    const listener = () => rerender((n) => n + 1);
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, []);
  const installed = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return {
    installed,
    ios,
    secure: window.isSecureContext,
    canPrompt: Boolean(deferredPrompt),
    async prompt() {
      const event = deferredPrompt;
      if (!event) return false;
      deferredPrompt = null;
      notify();
      await event.prompt();
      return (await event.userChoice).outcome === 'accepted';
    },
  };
}
