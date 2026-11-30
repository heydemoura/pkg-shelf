// The password screen, and the gate that shows it when PKG Shelf has a
// password and this browser has no session (see server/auth.js).
import React, { useEffect, useMemo, useState } from 'react';
import { api, whenLocked } from '../lib/api.js';
import { AuthContext, lastRole, rememberRole } from '../lib/auth.jsx';
import { DotGlyph, DotLoader } from '../components/dot.jsx';
import { Banner, Button, inputClass } from '../components/ui.jsx';

export function AuthGate({ children }) {
  const [state, setState] = useState('checking'); // checking | locked | open
  const [role, setRole] = useState(lastRole);
  const [guestEnabled, setGuestEnabled] = useState(false);
  // The server's answer (status or login) decides what the app shows.
  const apply = (auth) => {
    const next = auth.role || 'admin';
    setRole(next);
    rememberRole(next);
    setGuestEnabled(Boolean(auth.guestEnabled));
  };
  useEffect(() => {
    whenLocked(() => setState('locked'));
    api.auth()
      .then((auth) => {
        if (auth.authenticated) apply(auth);
        setState(auth.enabled && !auth.authenticated ? 'locked' : 'open');
      })
      // Server out of reach: the app shows that, and locks itself if the server asks later.
      .catch(() => setState('open'));
    return () => whenLocked(() => {});
  }, []);
  const value = useMemo(() => ({ role, guest: role === 'guest', guestEnabled, setGuestEnabled }), [role, guestEnabled]);
  if (state === 'checking') {
    return <div className="min-h-dvh flex items-center justify-center"><DotLoader className="text-[#0095ff]" style={{ width: '2.25rem', height: '2.25rem' }} /></div>;
  }
  if (state === 'locked') return <LoginView onUnlocked={(auth) => { apply(auth); setState('open'); }} />;
  // Keyed by role: signing in as someone else starts the app afresh.
  return <AuthContext.Provider value={value}><React.Fragment key={role}>{children}</React.Fragment></AuthContext.Provider>;
}

function LoginView({ onUnlocked }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError('');
    try {
      onUnlocked(await api.login(password));
    } catch (failure) {
      setError(failure.message);
      setPassword('');
      setBusy(false);
    }
  };

  return (
    <div className="min-h-dvh flex items-center justify-center px-5 py-10 pt-[max(2.5rem,env(safe-area-inset-top))]">
      <form onSubmit={submit} className="w-full max-w-sm rounded bg-ps-card border border-white/10 p-6 sm:p-8 space-y-5 shadow-2xl">
        <div className="flex flex-col items-center gap-4 text-center">
          <div className="w-14 h-14 rounded bg-[#0095ff] flex items-center justify-center border border-white/20">
            <DotGlyph name="logo" cell={4.6} color="#ffffff" />
          </div>
          <h1 className="font-dot text-3xl uppercase text-white leading-none">PKG Shelf</h1>
          <p className="text-sm text-zinc-400">Enter the password to continue.</p>
        </div>
        {/* Lets password managers file the password under a name. */}
        <input type="text" name="username" value="PKG Shelf" autoComplete="username" readOnly tabIndex={-1} aria-hidden="true" className="sr-only" />
        <input
          className={`${inputClass} !font-sans`}
          type="password"
          name="password"
          autoComplete="current-password"
          autoFocus
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder="Password"
          aria-label="Password"
        />
        {error && <Banner tone="rose">{error}</Banner>}
        <Button tone="primary" type="submit" busy={busy} disabled={!password} className="w-full font-bold">Unlock</Button>
      </form>
    </div>
  );
}
