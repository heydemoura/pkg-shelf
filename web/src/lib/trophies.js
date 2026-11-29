// Trophy data helpers shared by the Trophies page and the title page.
import { useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import { useApp } from './store.jsx';

// For status lines: how often trophies sync on their own ('' when they don't).
export function autoSyncLabel(minutes) {
  if (!minutes) return '';
  return minutes === 60 ? 'syncs every hour' : `syncs every ${minutes} min`;
}

// Opening a trophy page asks the server for a sync. The server runs one only
// when automatic sync is on and the data is over two minutes old.
export function useFreshTrophies(consoleId) {
  const { consoles } = useApp();
  const online = Boolean(consoles.find((entry) => entry.id === consoleId)?.status?.online);
  useEffect(() => {
    if (consoleId && online) api.syncTrophies(consoleId, { auto: true }).catch(() => {});
  }, [consoleId, online]);
}

export const GRADES = ['platinum', 'gold', 'silver', 'bronze'];
export const GRADE_COLOR = { platinum: '#7ad7ff', gold: '#e6b422', silver: '#c4ccd6', bronze: '#c98a55' };
// Points per grade on PS5; the progress percentage is weighted by them, like on the console.
const POINTS = { platinum: 300, gold: 90, silver: 30, bronze: 15 };

export function summarize(set, earned = {}) {
  const byGrade = Object.fromEntries(GRADES.map((grade) => [grade, { earned: 0, total: 0 }]));
  let points = 0;
  let earnedPoints = 0;
  let lastEarnedAt = 0;
  let count = 0;
  for (const trophy of set?.trophies || []) {
    const when = earned[trophy.id];
    const got = when !== undefined;
    byGrade[trophy.grade].total++;
    points += POINTS[trophy.grade];
    if (got) {
      byGrade[trophy.grade].earned++;
      earnedPoints += POINTS[trophy.grade];
      count++;
      lastEarnedAt = Math.max(lastEarnedAt, when || 0);
    }
  }
  return {
    total: set?.trophies?.length || 0,
    earned: count,
    percent: points ? Math.floor((earnedPoints / points) * 100) : 0,
    byGrade,
    lastEarnedAt,
    platinum: byGrade.platinum.earned > 0,
  };
}

// Which console's data and which console user to show. The choice is kept per browser.
export function useTrophyView() {
  const { trophies, target } = useApp();
  const [choice, setChoiceState] = useState(() => {
    try { return JSON.parse(localStorage.getItem('pkgshelf.trophyView') || '{}'); } catch { return {}; }
  });
  const setChoice = (next) => {
    setChoiceState(next);
    localStorage.setItem('pkgshelf.trophyView', JSON.stringify(next));
  };
  return useMemo(() => {
    const entries = Object.entries(trophies.consoles);
    const withData = entries.filter(([, entry]) => entry.syncedAt);
    const consoleId = [choice.consoleId, target?.id].find((id) => id && trophies.consoles[id]?.syncedAt)
      || withData[0]?.[0] || target?.id || entries[0]?.[0] || '';
    const entry = trophies.consoles[consoleId] || null;
    const users = entry?.users || [];
    // Default to the user with the most trophy sets.
    const ranked = [...users].sort((a, b) => Object.keys(entry.progress[b.id] || {}).length - Object.keys(entry.progress[a.id] || {}).length);
    const userId = users.some((user) => user.id === choice.userId) ? choice.userId : ranked[0]?.id || '';
    return {
      consoleId,
      entry,
      users,
      userId,
      user: users.find((user) => user.id === userId) || null,
      progress: entry?.progress?.[userId] || {},
      sets: trophies.sets,
      setUser: (id) => setChoice({ consoleId, userId: id }),
      setConsole: (id) => setChoice({ consoleId: id, userId: '' }),
    };
  }, [trophies, target, choice]);
}

// The trophy set of a title, using what any synced console knows.
export function setIdForTitle(trophies, titleId, preferConsole) {
  const id = String(titleId || '').toUpperCase();
  const order = Object.keys(trophies.consoles).sort((a, b) => (a === preferConsole ? -1 : b === preferConsole ? 1 : 0));
  for (const consoleId of order) {
    const setId = trophies.consoles[consoleId]?.titles?.[id];
    if (setId) return setId;
  }
  return '';
}
