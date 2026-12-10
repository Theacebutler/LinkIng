import { config } from '../../config';

// Auth tokens are HttpOnly cookies set by the API; the browser attaches
// them automatically to same-origin fetches via credentials: "include".
// JavaScript never sees (and never sends) a token.

let refreshPromise: Promise<boolean> | null = null;
let onSessionExpired: (() => void) | null = null;

export function setOnSessionExpired(handler: (() => void) | null): void {
  onSessionExpired = handler;
}

/** Exchange the refresh cookie for a new access cookie. Deduped across
 * concurrent callers and serialized across tabs via the Web Locks API. */
export async function refreshSession(): Promise<boolean> {
  if (refreshPromise) return refreshPromise;
  const attempt = async (): Promise<boolean> => {
    const res = await fetch(`${config.VITE_API_URL}/users/refresh`, {
      method: 'POST',
      credentials: 'include',
    });
    return res.ok;
  };
  refreshPromise = (async () => {
    try {
      if (typeof navigator !== 'undefined' && 'locks' in navigator) {
        return await navigator.locks.request('linking-session-refresh', attempt);
      }
      return await attempt();
    } catch {
      return false;
    }
  })();
  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

export async function fetchWithAuth(url: string, method: string = 'GET', body?: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, { method, headers, body, credentials: 'include' });

  if (response.status !== 401) return response;

  // Access cookie expired: try exactly one refresh, then retry once.
  const refreshed = await refreshSession();
  if (!refreshed) {
    onSessionExpired?.();
    return response;
  }
  return fetch(url, { method, headers, body, credentials: 'include' });
}
