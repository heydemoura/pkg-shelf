// Who is using the app: an admin (everything) or a guest (the library and its
// package files only, see server/auth.js). The server enforces it; the app
// only hides what a guest can't use.
import { createContext, useContext } from 'react';

const ROLE_KEY = 'pkgshelf.role';

export const AuthContext = createContext({ role: 'admin', guest: false, guestEnabled: false, setGuestEnabled: () => {} });

export const useAuth = () => useContext(AuthContext);

// Remembered so an installed app opened away from home shows the right screens.
export function rememberRole(role) {
  try { localStorage.setItem(ROLE_KEY, role); } catch {}
}

export function lastRole() {
  try { return localStorage.getItem(ROLE_KEY) === 'guest' ? 'guest' : 'admin'; } catch { return 'admin'; }
}
