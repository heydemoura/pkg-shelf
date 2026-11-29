// Minimal history-API router: enough for five top-level screens.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

const RouterContext = createContext({ path: '/', search: '', navigate: () => {}, back: () => {} });

export function RouterProvider({ children }) {
  const [location, setLocation] = useState(() => ({ path: window.location.pathname, search: window.location.search }));
  // Remembers in-app navigation depth so "Back" can pop instead of pushing.
  const [depth, setDepth] = useState(0);

  useEffect(() => {
    const onPop = () => {
      setLocation({ path: window.location.pathname, search: window.location.search });
      setDepth((value) => Math.max(0, value - 1));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((to, { replace = false } = {}) => {
    if (to === window.location.pathname + window.location.search) return;
    if (replace) window.history.replaceState(null, '', to);
    else {
      window.history.pushState(null, '', to);
      setDepth((value) => value + 1);
    }
    setLocation({ path: window.location.pathname, search: window.location.search });
    window.scrollTo(0, 0);
  }, []);

  const back = useCallback((fallback = '/') => {
    if (depth > 0) window.history.back();
    else navigate(fallback, { replace: true });
  }, [depth, navigate]);

  const value = useMemo(() => ({ path: location.path, search: location.search, navigate, back }), [location, navigate, back]);
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export const useRouter = () => useContext(RouterContext);

export function Link({ to, className, children, onClick, ...rest }) {
  const { navigate } = useRouter();
  return (
    <a
      href={to}
      className={className}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigate(to);
      }}
      {...rest}
    >
      {children}
    </a>
  );
}

export const titlePath = (key) => `/title/${encodeURIComponent(key)}`;
