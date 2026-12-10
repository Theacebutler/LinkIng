import { config } from "../../config"
import { fetchWithAuth } from "./authClient"
import type { SessionUser } from "../types/auth"

interface SessionResponse {
  user: SessionUser
  tokenType: string
  expiresIn: number
}

async function parseSession(res: Response, fallbackMessage: string): Promise<SessionUser> {
  const data = await res.json().catch(() => null) as (SessionResponse & { error?: string }) | null
  if (!res.ok || !data?.user) {
    throw new Error(data?.error ?? fallbackMessage)
  }
  return data.user
}

function postJson(url: string, body: unknown) {
  return fetch(url, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

/** Silently establish a session: recognized device, refreshed session, or brand-new device user. */
export async function bootstrapDevice(): Promise<SessionUser> {
  const res = await fetch(`${config.VITE_API_URL}/auth/device`, { method: "POST", credentials: "include" })
  return parseSession(res, "Failed to establish a session on this device")
}

export async function fetchMe(): Promise<SessionUser> {
  const res = await fetchWithAuth(`${config.VITE_API_URL}/users/me`)
  return parseSession(res, "Not signed in")
}

export async function login(username: string, password: string): Promise<SessionUser> {
  const res = await postJson(`${config.VITE_API_URL}/users/login`, { username, password })
  if (res.status === 401) throw new Error("Invalid username or password")
  return parseSession(res, "Login failed")
}

/**
 * Register-or-login: a new username creates the account (then logs in);
 * an existing username with a valid password logs straight in.
 */
export async function register(username: string, password: string): Promise<SessionUser> {
  const res = await postJson(`${config.VITE_API_URL}/users/register`, { username, password })
  switch (res.status) {
    case 200: {
      // Existing user, server already issued a session.
      return parseSession(res, "Login failed")
    }
    case 201:
      return login(username, password)
    case 401:
      throw new Error("Invalid username or password")
    case 400:
      throw new Error("Username and password required")
    default:
      throw new Error("Unknown error")
  }
}

/** Attach username+password credentials to the current (device) account. */
export async function linkPassword(username: string, password: string): Promise<SessionUser> {
  const res = await postJson(`${config.VITE_API_URL}/users/link-password`, { username, password })
  if (res.status === 409) throw new Error("Username already taken")
  return parseSession(res, "Failed to link credentials")
}

export async function logout(): Promise<void> {
  await fetch(`${config.VITE_API_URL}/users/logout`, { method: "POST", credentials: "include" })
}

export async function GoogleLogin() {
  const res = await fetch(`${config.VITE_API_URL}/auth/google/login`, { credentials: "include" })
  if (!res.ok) {
    throw new Error("Failed to get Google login URL")
  }
  const { redirectUrl } = await res.json() as { redirectUrl: string }
  window.location.href = redirectUrl
}

let googleCallbackHandled = false

export async function handleGoogleCallback(): Promise<SessionUser | null> {
  if (googleCallbackHandled) return null
  const params = new URLSearchParams(window.location.search)
  const code = params.get('code')
  const state = params.get('state')
  if (!code || !state) return null
  // Remove code/state from URL immediately so re-renders don't re-trigger
  window.history.replaceState({}, document.title, window.location.pathname)

  const res = await fetch(`${config.VITE_API_URL}/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { credentials: "include" })
  if (!res.ok) {
    return null
  }
  googleCallbackHandled = true
  return parseSession(res, "Google sign-in failed")
}

export async function getUserKey(): Promise<{ key: string, owner: string }> {
  const res = await fetchWithAuth(`${config.VITE_API_URL}/users/get-key`)
  if (!res.ok) throw new Error("Failed to fetch API key")
  return await res.json() as { key: string, owner: string }
}
