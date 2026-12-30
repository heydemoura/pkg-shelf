// Application state: one context fed by the REST API plus a server-sent-events
// stream, so every open tab follows scans, console status and installs live.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, locked } from './api.js';
import { useAuth } from './auth.jsx';
import { FINISHED_STATES, PENDING_STATES } from './titles.js';

const AppContext = createContext(null);
export const useApp = () => useContext(AppContext);

const EMPTY_LIBRARY = { revision: 0, packages: [], scan: { scanning: false, phase: 'idle', done: 0, total: 0, current: '' }, roots: [], problems: [] };
const TARGET_KEY = 'pkgshelf.target';

let toastSerial = 0;

export function AppProvider({ children }) {
  const [ready, setReady] = useState(false);
  const [connected, setConnected] = useState(true);
  const [meta, setMeta] = useState(null);
  const [settings, setSettings] = useState({ libraryPaths: [], scanIntervalMinutes: 10 });
  const [library, setLibrary] = useState(EMPTY_LIBRARY);
  const [consoles, setConsoles] = useState([]);
  const [installs, setInstalls] = useState([]);
  const [trophies, setTrophies] = useState({ revision: 0, sets: {}, consoles: {} });
  const [uninstalls, setUninstalls] = useState([]);
  const [hltb, setHltb] = useState({ status: null, titles: {} });
  const [eligibility, setEligibility] = useState(null);
  const [targetId, setTargetIdState] = useState(() => localStorage.getItem(TARGET_KEY) || '');
  const [toasts, setToasts] = useState([]);

  const toast = useCallback((message, type = 'info') => {
    const id = ++toastSerial;
    setToasts((list) => [...list.slice(-3), { id, message, type }]);
    setTimeout(() => setToasts((list) => list.filter((entry) => entry.id !== id)), type === 'error' ? 6500 : 4000);
  }, []);

  // ---- target console --------------------------------------------------------
  const target = useMemo(
    () => consoles.find((entry) => entry.id === targetId) || consoles[0] || null,
    [consoles, targetId],
  );
  const setTargetId = useCallback((id) => {
    localStorage.setItem(TARGET_KEY, id);
    setTargetIdState(id);
  }, []);

  // ---- loading ---------------------------------------------------------------
  const libraryRevision = useRef(0);
  const loadLibrary = useCallback(async () => {
    const data = await api.library();
    libraryRevision.current = data.revision;
    setLibrary(data);
  }, []);

  // A guest only gets the library and its files (the server refuses the rest).
  const { guest } = useAuth();
  const hltbEnabled = useRef(null);
  const loadHltb = useCallback(() => api.hltb().then((data) => {
    hltbEnabled.current = data.status.enabled;
    setHltb(data);
  }).catch(() => {}), []);
  const loadAll = useCallback(async () => {
    if (guest) {
      setMeta(await api.meta());
      await loadLibrary();
      void loadHltb();
      return;
    }
    const [metaData, settingsData, consoleData, installData, uninstallData] = await Promise.all([api.meta(), api.settings(), api.consoles(), api.installs(), api.uninstalls()]);
    setMeta(metaData);
    setSettings(settingsData);
    setConsoles(consoleData);
    setInstalls(installData.jobs);
    setUninstalls(uninstallData);
    await loadLibrary();
    void loadHltb();
    setTrophies(await api.trophies());
  }, [loadLibrary, loadHltb, guest]);

  // ---- eligibility of the target console ----------------------------------------
  const targetKey = target ? target.id : '';
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const eligibilityTimer = useRef(null);
  const loadEligibility = useCallback(async (id) => {
    if (!id) {
      setEligibility(null);
      return;
    }
    try {
      const data = await api.eligibility(id);
      // Ignore answers for a console that stopped being the target meanwhile.
      if (id === targetKeyRef.current) setEligibility(data);
    } catch {
      if (id === targetKeyRef.current) setEligibility(null);
    }
  }, []);

  useEffect(() => {
    setEligibility(null);
    void loadEligibility(targetKey);
  }, [targetKey, loadEligibility]);

  // ---- live updates ----------------------------------------------------------
  const seenStates = useRef(new Map());
  const applyInstalls = useCallback((jobs) => {
    for (const job of jobs) {
      const before = seenStates.current.get(job.id);
      if (before && before !== job.state && FINISHED_STATES.has(job.state)) {
        const name = job.title_name || job.filename || 'Package';
        if (job.state === 'completed') toast(job.copy ? `${name} copied to ${job.console_name}` : `${name} installed on ${job.console_name}`, 'success');
        else if (job.state === 'failed') toast(`${name}: ${job.error || 'installation failed'}`, 'error');
      }
      seenStates.current.set(job.id, job.state);
    }
    setInstalls(jobs);
  }, [toast]);

  const seenUninstalls = useRef(new Map());
  const applyUninstalls = useCallback((jobs) => {
    for (const job of jobs) {
      const before = seenUninstalls.current.get(job.id);
      if (before === 'running' && job.state === 'completed') toast(`${job.title_name} uninstalled from ${job.console_name}`, 'success');
      else if (before === 'running' && job.state === 'failed') toast(`${job.title_name}: ${job.error}`, 'error');
      seenUninstalls.current.set(job.id, job.state);
    }
    setUninstalls(jobs);
  }, [toast]);

  useEffect(() => {
    let source = null;
    let closed = false;
    let retry = null;

    const connect = () => {
      source = new EventSource('/api/events');
      source.onopen = () => {
        setConnected(true);
        loadAll().then(() => setReady(true)).catch(() => {});
        void loadEligibility(targetKeyRef.current);
      };
      source.onerror = () => {
        setConnected(false);
        // EventSource retries by itself unless the server answered with an error.
        if (source.readyState === EventSource.CLOSED && !closed) {
          // A refused stream can mean the session ended: then show the login screen.
          api.auth().then((state) => { if (state.enabled && !state.authenticated) locked(); }).catch(() => {});
          clearTimeout(retry);
          retry = setTimeout(connect, 2000);
        }
      };
      source.addEventListener('library', (event) => {
        const status = JSON.parse(event.data);
        setLibrary((current) => ({ ...current, scan: status.scan }));
        if (status.revision !== libraryRevision.current) {
          libraryRevision.current = status.revision;
          loadLibrary().catch(() => {});
        }
      });
      source.addEventListener('consoles', (event) => setConsoles(JSON.parse(event.data)));
      source.addEventListener('installs', (event) => applyInstalls(JSON.parse(event.data)));
      source.addEventListener('uninstalls', (event) => applyUninstalls(JSON.parse(event.data)));
      // Game lengths: the status, and the titles that changed.
      source.addEventListener('hltb', (event) => {
        const update = JSON.parse(event.data);
        // Turned on or off: every title's state changes, so load them all again.
        const flipped = hltbEnabled.current !== null && hltbEnabled.current !== update.status.enabled;
        hltbEnabled.current = update.status.enabled;
        if (flipped) void loadHltb();
        setHltb((current) => ({ status: update.status, titles: { ...current.titles, ...update.titles } }));
      });
      source.addEventListener('trophies', () => { api.trophies().then(setTrophies).catch(() => {}); });
      source.addEventListener('trophy-sync', (event) => {
        const status = JSON.parse(event.data);
        setTrophies((current) => (current.consoles[status.consoleId]
          ? { ...current, consoles: { ...current.consoles, [status.consoleId]: { ...current.consoles[status.consoleId], ...status } } }
          : current));
      });
      source.addEventListener('progress', (event) => {
        const patches = new Map(JSON.parse(event.data).map((patch) => [patch.id, patch]));
        setInstalls((list) => list.map((job) => (patches.has(job.id) ? { ...job, ...patches.get(job.id) } : job)));
      });
      source.addEventListener('eligibility', (event) => {
        const { consoleId } = JSON.parse(event.data);
        if (consoleId !== targetKeyRef.current) return;
        clearTimeout(eligibilityTimer.current);
        eligibilityTimer.current = setTimeout(() => loadEligibility(consoleId), 150);
      });
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      clearTimeout(eligibilityTimer.current);
      source?.close();
    };
  }, [loadAll, loadLibrary, loadHltb, loadEligibility, applyInstalls, applyUninstalls]);

  // A console coming back online gets fresh eligibility data shortly after.
  const targetOnline = Boolean(target?.status?.online);
  useEffect(() => {
    if (targetKey && targetOnline) void loadEligibility(targetKey);
  }, [targetKey, targetOnline, loadEligibility]);

  // ---- actions ---------------------------------------------------------------
  const guard = useCallback(async (action, failure) => {
    try {
      return await action();
    } catch (error) {
      toast(failure ? `${failure}: ${error.message}` : error.message, 'error');
      return null;
    }
  }, [toast]);

  const actions = useMemo(() => ({
    rescan: () => guard(async () => {
      const status = await api.scan();
      setLibrary((current) => ({ ...current, scan: status.scan }));
      return status;
    }),
    saveSettings: (patch) => guard(async () => {
      const saved = await api.saveSettings(patch);
      setSettings(saved);
      return saved;
    }),
    addConsole: async (fields) => {
      const created = await api.addConsole(fields);
      setConsoles((list) => (list.some((entry) => entry.id === created.id) ? list : [...list, created]));
      return created;
    },
    updateConsole: async (id, fields) => {
      const updated = await api.updateConsole(id, fields);
      setConsoles((list) => list.map((entry) => (entry.id === id ? updated : entry)));
      return updated;
    },
    removeConsole: (id) => guard(async () => {
      await api.removeConsole(id);
      setConsoles((list) => list.filter((entry) => entry.id !== id));
      return true;
    }),
    syncTrophies: (id) => guard(async () => {
      const status = await api.syncTrophies(id);
      setTrophies((current) => ({ ...current, consoles: { ...current.consoles, [id]: { users: [], titles: {}, progress: {}, ...current.consoles[id], ...status } } }));
      return status;
    }, 'Trophy sync'),
    refreshConsole: (id) => guard(async () => {
      const updated = await api.refreshConsole(id);
      setConsoles((list) => list.map((entry) => (entry.id === id ? updated : entry)));
      return updated;
    }),
    forgetInstalled: (id, titleId) => guard(async () => {
      const data = await api.forgetInstalled(id, titleId);
      if (id === targetKeyRef.current) setEligibility(data);
      return data;
    }),
    refreshEligibility: (id) => guard(async () => {
      const data = await api.refreshEligibility(id);
      if (id === targetKeyRef.current) setEligibility(data);
      return data;
    }),
    install: (consoleId, packages) => guard(async () => {
      const result = await api.install(consoleId, packages.map((pkg) => pkg.id));
      const count = result.jobs.length;
      if (count) toast(`${count} package${count === 1 ? '' : 's'} added to install queue`, 'success');
      if (result.skipped.length) toast(`${result.skipped.length} skipped: ${result.skipped[0].reason}`, 'info');
      api.installs().then((data) => setInstalls(data.jobs)).catch(() => {});
      return result;
    }),
    // How long to beat: a title's entry, as the server answered it. An answer
    // older than what a live update already brought is ignored unless `force`.
    putHltb: (titleId, view, { force = false } = {}) => setHltb((current) => {
      const known = current.titles[titleId];
      if (!force && known && known.checkedAt > view.checkedAt) return current;
      return { ...current, titles: { ...current.titles, [titleId]: view } };
    }),
    uninstall: (consoleId, titleId) => guard(async () => {
      const job = await api.uninstall(consoleId, titleId);
      setUninstalls((list) => [job, ...list.filter((entry) => entry.id !== job.id)]);
      return job;
    }, 'Uninstall'),
    cancelInstall: (id) => guard(() => api.cancelInstall(id)),
    retryInstall: (id) => guard(() => api.retryInstall(id)),
    removeInstall: (id) => guard(async () => {
      await api.removeInstall(id);
      setInstalls((list) => list.filter((job) => job.id !== id));
    }),
    clearInstalls: () => guard(async () => {
      await api.clearInstalls();
      setInstalls((list) => list.filter((job) => !FINISHED_STATES.has(job.state)));
    }),
  }), [guard, toast]);

  const pendingInstalls = useMemo(() => installs.filter((job) => PENDING_STATES.has(job.state)), [installs]);

  const value = useMemo(() => ({
    ready, connected, meta, settings, library, consoles, installs, pendingInstalls, trophies, uninstalls, hltb,
    target, setTargetId,
    eligibility: target && eligibility?.consoleId === target.id ? eligibility : null,
    toasts, toast,
    ...actions,
  }), [ready, connected, meta, settings, library, consoles, installs, pendingInstalls, trophies, uninstalls, hltb, target, setTargetId, eligibility, toasts, toast, actions]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
