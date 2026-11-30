import React, { useEffect, useState } from 'react';
import { AppProvider, useApp } from './lib/store.jsx';
import { RouterProvider, useRouter } from './lib/router.jsx';
import { BottomNav, Footer, Header } from './components/layout.jsx';
import { Toasts } from './components/ui.jsx';
import LibraryView from './views/LibraryView.jsx';
import TitleView from './views/TitleView.jsx';
import InstallsView from './views/InstallsView.jsx';
import ConsolesView from './views/ConsolesView.jsx';
import TrophiesView from './views/TrophiesView.jsx';
import SettingsView from './views/SettingsView.jsx';
import { AuthGate } from './views/LoginView.jsx';
import { useAuth } from './lib/auth.jsx';

function Screen() {
  const { path } = useRouter();
  const { guest } = useAuth();
  if (path.startsWith('/title/')) {
    let id = path.slice('/title/'.length);
    try { id = decodeURIComponent(id); } catch {}
    return <TitleView id={id} key={id} />;
  }
  // Guests: the library, its titles and their own settings; nothing about consoles.
  if (guest) return path.startsWith('/settings') ? <SettingsView /> : <LibraryView />;
  if (path.startsWith('/installs')) return <InstallsView />;
  if (path.startsWith('/trophies')) {
    const setId = path.slice('/trophies/'.length) || '';
    return <TrophiesView setId={setId} key={setId} />;
  }
  if (path.startsWith('/consoles')) return <ConsolesView />;
  if (path.startsWith('/settings')) return <SettingsView />;
  return <LibraryView />;
}

function Shell() {
  const { toasts, connected, ready, pendingInstalls } = useApp();
  // The installed app can open from its cache while the server is out of reach.
  const [slowStart, setSlowStart] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlowStart(true), 5000);
    return () => clearTimeout(timer);
  }, []);

  // Mirror install progress in the tab title, like PKG Manager does.
  useEffect(() => {
    const installing = pendingInstalls.find((job) => job.state === 'installing');
    document.title = installing
      ? `(${Math.floor(installing.progress || 0)}%) PKG Shelf`
      : pendingInstalls.length ? `(${pendingInstalls.length}) PKG Shelf` : 'PKG Shelf';
  }, [pendingInstalls]);

  return (
    <div className="min-h-dvh flex flex-col">
      <Header />
      {!connected && (ready || slowStart) && (
        <div className="bg-amber-500/15 border-b border-amber-500/30 text-amber-200 text-xs sm:text-sm px-4 py-2 text-center">
          {ready ? 'Connection to PKG Shelf lost. Reconnecting…' : 'Can\'t reach the PKG Shelf server. Check that you are on your home network. Retrying…'}
        </div>
      )}
      <main className="flex-1 w-full max-w-[1500px] mx-auto px-3 sm:px-6 py-5 sm:py-6">
        <Screen />
      </main>
      <Footer />
      <div className="md:hidden h-[calc(4.25rem+env(safe-area-inset-bottom))]" aria-hidden="true" />
      <BottomNav />
      <Toasts toasts={toasts} />
    </div>
  );
}

export default function App() {
  return (
    <RouterProvider>
      <AuthGate>
        <AppProvider>
          <Shell />
        </AppProvider>
      </AuthGate>
    </RouterProvider>
  );
}
