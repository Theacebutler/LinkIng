// Shared helpers for auth handler tests: tokens now arrive as HttpOnly
// cookies instead of in the response body.

export function getSetCookies(res: Response): string[] {
  const anyHeaders = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") return anyHeaders.getSetCookie();
  const single = res.headers.get("Set-Cookie");
  return single ? [single] : [];
}

export function extractCookie(res: Response, name: string): string | undefined {
  for (const cookie of getSetCookies(res)) {
    const first = cookie.split(";")[0] ?? "";
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq) === name) {
      return first.slice(eq + 1);
    }
  }
  return undefined;
}

export function extractAccessToken(res: Response): string {
  const token = extractCookie(res, "accessToken");
  if (!token) throw new Error("No accessToken cookie in auth response");
  return token;
}

export function cookieHeader(res: Response): string {
  return getSetCookies(res)
    .map((c) => (c.split(";")[0] ?? "").trim())
    .filter(Boolean)
    .join("; ");
}
