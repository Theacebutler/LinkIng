import { createContext, type Context } from 'react';
import type { SessionUser } from '../types/auth';

export interface AuthContextValue {
  user: SessionUser | null;
  isLogin: boolean;
  loading: boolean;
  login: (username: string, password: string) => Promise<SessionUser>;
  register: (username: string, password: string) => Promise<SessionUser>;
  linkPassword: (username: string, password: string) => Promise<SessionUser>;
  logout: () => Promise<void>;
}

export const AuthContext: Context<AuthContextValue | null> = createContext<AuthContextValue | null>(null);
