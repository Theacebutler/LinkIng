import { config } from "../config";

export const ACCESS_COOKIE = "accessToken";
export const REFRESH_COOKIE = "refreshToken";
export const DEVICE_COOKIE = "linking_device";
export const OAUTH_STATE_COOKIE = "oauth_state";
export const OAUTH_LINK_COOKIE = "oauth_link";

const isSecure = config.IS_PROD || (config.FRONTEND_URL ?? "").startsWith("https://");

interface CookieOptions {
  maxAge: number;
  path?: string;
  httpOnly?: boolean;
}

export function serializeCookie(name: string, value: string, opts: CookieOptions): string {
  const parts = [
    `${name}=${value}`,
    `Max-Age=${opts.maxAge}`,
    `Path=${opts.path ?? "/"}`,
    "SameSite=Lax",
  ];
  if (opts.httpOnly !== false) parts.push("HttpOnly");
  if (isSecure) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookie(name: string, path: string = "/"): string {
  return serializeCookie(name, "", { maxAge: 0, path });
}

/** Attach one or more Set-Cookie headers to a Headers object. */
export function appendCookie(headers: Headers, cookie: string): void {
  headers.append("Set-Cookie", cookie);
}

export function accessCookie(token: string): string {
  return serializeCookie(ACCESS_COOKIE, token, { maxAge: config.ACCESS_TTL_SECONDS, path: "/" });
}

export function refreshCookie(token: string): string {
  return serializeCookie(REFRESH_COOKIE, token, { maxAge: config.REFRESH_TTL_DAYS * 86400, path: "/api/users" });
}

export function deviceCookie(secret: string): string {
  return serializeCookie(DEVICE_COOKIE, secret, { maxAge: config.DEVICE_TTL_DAYS * 86400, path: "/api" });
}

export function clearAuthCookies(headers: Headers): void {
  appendCookie(headers, clearCookie(ACCESS_COOKIE, "/"));
  appendCookie(headers, clearCookie(REFRESH_COOKIE, "/api/users"));
}

export function clearDeviceCookie(headers: Headers): void {
  appendCookie(headers, clearCookie(DEVICE_COOKIE, "/api"));
}

/**
 * Get a cookie value from a request object.
 *
 * @param cookieName - The name of the cookie to get
 * @param request - The request object
 * @returns The value of the cookie or undefined if not found
 **/
export function parseCookies(cookieName: string, request: Request): string | undefined {
  const cookieHeader = request.headers.get("Cookie")
  if (!cookieHeader) return undefined
  const cookies = cookieHeader.split(";")
  for (const cookie of cookies) {
    const eq = cookie.indexOf("=")
    if (eq === -1) continue
    const k = cookie.slice(0, eq).trim()
    if (k === cookieName) {
      return cookie.slice(eq + 1).trim()
    }
  }
  return undefined
}

export function parseAllCookies(request: Request): Map<string, string> {
  const out = new Map<string, string>();
  const header = request.headers.get("Cookie");
  if (!header) return out;
  for (const pair of header.split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    out.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return out;
}
