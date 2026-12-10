import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { SessionUser } from '../types/auth';
import {
  bootstrapDevice,
  handleGoogleCallback,
  linkPassword as linkPasswordRequest,
  login as loginRequest,
  logout as logoutRequest,
  register as registerRequest,
} from '../utils/authHelpers';
import { setOnSessionExpired } from '../utils/authClient';
import { AuthContext } from './auth-context';

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);
  const bootstrapped = useRef(false);
  const navigate = useNavigate();
  const location = useLocation();
  const pathnameRef = useRef(location.pathname);
  useEffect(() => {
    pathnameRef.current = location.pathname;
  }, [location.pathname]);

  // On mount: finish a Google OAuth return if present, otherwise silently
  // bootstrap/recognize this device's session (no login wall).
  useEffect(() => {
    if (bootstrapped.current) return;
    bootstrapped.current = true;
    (async () => {
      try {
        const googleUser = await handleGoogleCallback();
        if (googleUser) {
          setUser(googleUser);
          navigate('/dashboard', { replace: true });
          return;
        }
        setUser(await bootstrapDevice());
      } catch (err) {
        console.error('Failed to bootstrap device session', err);
        setUser(null);
      } finally {
        setLoading(false);
      }
    })();
  }, [navigate]);

  // A dead session mid-app (refresh rejected) sends the user to the login page.
  useEffect(() => {
    setOnSessionExpired(() => {
      setUser(null);
      if (pathnameRef.current.startsWith('/dashboard')) {
        navigate('/login', { replace: true });
      }
    });
    return () => setOnSessionExpired(null);
  }, [navigate]);

  const login = useCallback(async (username: string, password: string) => {
    const sessionUser = await loginRequest(username, password);
    setUser(sessionUser);
    return sessionUser;
  }, []);

  const register = useCallback(async (username: string, password: string) => {
    const sessionUser = await registerRequest(username, password);
    setUser(sessionUser);
    return sessionUser;
  }, []);

  const linkPassword = useCallback(async (username: string, password: string) => {
    const sessionUser = await linkPasswordRequest(username, password);
    setUser(sessionUser);
    return sessionUser;
  }, []);

  const logout = useCallback(async () => {
    await logoutRequest();
    setUser(null);
  }, []);

  return (
    <AuthContext.Provider value={{ user, isLogin: user !== null, loading, login, register, linkPassword, logout }}>
      {children}
    </AuthContext.Provider>
  );
}
