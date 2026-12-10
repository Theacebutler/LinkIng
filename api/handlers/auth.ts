import bcrypt from "bcrypt";
import { SignJWT, jwtVerify } from "jose";
import { config } from "../config";
import { createAccessToken, createRefreshToken, verifyRefreshToken, access_secret } from "../utils/jwt";
import { db } from "../db";
import { eq, isNotNull, isNull } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { generateState, OAuth2Client } from "oslo/oauth2"
import { getStoredToken, revokeToken, revokeTokenFamily, storeRefreshToken } from "../utils/tokenStore";
import { json } from "../utils/jsonResponseUtil";
import { devicesTable, refreshTokensTable, resourcesTable, usersTable } from "../db/schema";
import { validateCredentials } from "../utils/validateCred";
import { withAuth, getAccessToken, type AuthenticatedRequest } from "../utils/middleware";
import { verifyAccessToken } from "../utils/jwt";
import type { GoogleUser, PublicUser, User } from "../shared/types";
import {
  ACCESS_COOKIE,
  DEVICE_COOKIE,
  OAUTH_LINK_COOKIE,
  OAUTH_STATE_COOKIE,
  REFRESH_COOKIE,
  appendCookie,
  clearAuthCookies,
  clearCookie,
  clearDeviceCookie,
  deviceCookie as deviceCookieHeader,
  accessCookie as accessCookieHeader,
  refreshCookie as refreshCookieHeader,
  parseCookies,
} from "../utils/cookies";
import { getDeviceFromCookie, resolveDeviceForUser, createDevice, getUserById, getUserByUsername, type UserRow } from "../utils/devices";
import networkLogger from "../utils/logger";

// ---------- shared session helpers ----------

export function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    username: user.username,
    kind: user.kind,
    email: user.email ?? null,
    hasPassword: user.kind === "password" && !!user.password,
    linkedGoogle: !!user.googleOauthId,
  };
}

interface SessionPair {
  accessToken: string;
  refreshToken: string;
  tokenID: string;
  familyId: string;
  deviceId: number | null;
}

async function issuePair(user: UserRow, familyId: string, deviceId: number | null, deviceInfo: string): Promise<SessionPair> {
  const accessToken = await createAccessToken(user.username, user.id);
  const { refreshToken, tokenID } = await createRefreshToken(user.username, user.id);
  await storeRefreshToken({ tokenId: tokenID, userId: user.id, familyId, deviceInfo, deviceId });
  return { accessToken, refreshToken, tokenID, familyId, deviceId };
}

/** Mint a pair and build the JSON response with HttpOnly auth cookies set. */
async function sessionResponse(
  request: Request,
  user: UserRow,
  opts: { familyId?: string; deviceId?: number | null; resolveDevice?: boolean; status?: number; extraHeaders?: (h: Headers) => void } = {},
): Promise<Response> {
  const deviceInfo = request.headers.get("User-Agent") || "Unknown";
  let deviceId = opts.deviceId ?? null;
  let newDeviceSecret: string | undefined;
  if (opts.resolveDevice !== false) {
    const resolved = await resolveDeviceForUser(request, user.id);
    deviceId = resolved.device.id;
    newDeviceSecret = resolved.secret;
  }
  const pair = await issuePair(user, opts.familyId ?? crypto.randomUUID(), deviceId, deviceInfo);

  const headers = new Headers({ "Content-Type": "application/json", "Access-Control-Allow-Origin": config.FRONTEND_URL as string });
  appendCookie(headers, accessCookieHeader(pair.accessToken));
  appendCookie(headers, refreshCookieHeader(pair.refreshToken));
  if (newDeviceSecret) appendCookie(headers, deviceCookieHeader(newDeviceSecret));
  opts.extraHeaders?.(headers);
  return new Response(JSON.stringify({
    user: toPublicUser(user),
    tokenType: "Bearer",
    expiresIn: config.ACCESS_TTL_SECONDS,
  }), { status: opts.status ?? 200, headers });
}

async function userFromPayload(payload: { sub: string; uid?: number }): Promise<UserRow | undefined> {
  if (payload.uid !== undefined) {
    const byId = await getUserById(payload.uid);
    if (byId) return byId;
  }
  return getUserByUsername(payload.sub);
}

/** Verify + rotate a refresh token. Returns a fresh pair, or an error Response. */
async function rotateRefreshToken(request: Request, refreshToken: string): Promise<{ user: UserRow; pair: SessionPair } | Response> {
  let payload;
  try {
    payload = await verifyRefreshToken(refreshToken);
  } catch {
    return json({ error: "Invalid refresh token" }, 401);
  }
  const storedToken = await getStoredToken(payload.jti as string);
  if (!storedToken) {
    return json({ error: "Refresh token not found" }, 401);
  }
  if (Date.parse(storedToken.expiresAt) <= Date.now()) {
    return json({ error: "Refresh token expired" }, 401);
  }
  const user = await userFromPayload(payload);
  if (!user || user.id !== storedToken.userId) {
    return json({ error: "Refresh token not found" }, 401);
  }

  if (storedToken.revoked) {
    // Grace window: a just-rotated predecessor being replayed usually means
    // a lost response or a second tab racing the rotation, not theft.
    const revokedAtMs = storedToken.revokedAt ? Date.parse(storedToken.revokedAt) : 0;
    if (storedToken.replacedByJtiHash && Date.now() - revokedAtMs < 30_000) {
      const pair = await issuePair(user, storedToken.familyId, storedToken.deviceId, storedToken.deviceInfo);
      return { user, pair };
    }
    // SECURITY: Token reuse detected - possible theft! Revoke entire family.
    await revokeTokenFamily(storedToken.familyId);
    return json({ error: "Token reuse detected. All sessions revoked." }, 401);
  }

  const pair = await issuePair(user, storedToken.familyId, storedToken.deviceId, storedToken.deviceInfo);
  await revokeToken(payload.jti as string, pair.tokenID);
  return { user, pair };
}

function pairResponse(user: UserRow, pair: SessionPair, status = 200): Response {
  const headers = new Headers({ "Content-Type": "application/json", "Access-Control-Allow-Origin": config.FRONTEND_URL as string });
  appendCookie(headers, accessCookieHeader(pair.accessToken));
  appendCookie(headers, refreshCookieHeader(pair.refreshToken));
  return new Response(JSON.stringify({
    user: toPublicUser(user),
    tokenType: "Bearer",
    expiresIn: config.ACCESS_TTL_SECONDS,
  }), { status, headers });
}

async function getRefreshTokenFromRequest(request: Request): Promise<string | undefined> {
  const fromCookie = parseCookies(REFRESH_COOKIE, request);
  if (fromCookie) return fromCookie;
  try {
    const body = await request.clone().json() as { refreshToken?: string };
    return body.refreshToken;
  } catch {
    return undefined;
  }
}

// ---------- register / login ----------

// this function should take in the register request and return a response with the userId
export async function register(request: Request): Promise<Response> {
  try {
    const body = await request.clone().json() as { username: string; password: string; };
    const { username, password } = body;

    if (!username || !password) {
      return json({ error: "Username and password required" }, 400);
    }
    if (password.length < 8) {
      return json({ error: "Password must be at least 8 characters" }, 400);
    }

    const [existingUser] = await db.select()
      .from(usersTable)
      .where(eq(usersTable.username, username))
      .limit(1);

    if (existingUser) {
      // Existing username + valid password = log in (register doubles as login in the UI)
      const user = await validateCredentials(username, password);
      if (!user) {
        return json({ error: "Invalid username or password" }, 401);
      }
      return login(request);
    }

    const hashedPassword = await bcrypt.hash(password, config.SALT_ROUNDS);
    const newUser: User = {
      username,
      password: hashedPassword,
      kind: "password",
    };
    let id: number | undefined;
    try {
      const out = await db.insert(usersTable).values(newUser).returning();
      id = out[0]?.id;
    } catch (err) {
      networkLogger.error(err)
      return json({ error: "Registration failed" }, 500);
    }

    return json({ message: "User created successfully", userId: id }, 201);
  } catch (error) {
    networkLogger.error(error)
    return json({ error: "Registration failed" }, 500);
  }
}

export async function login(request: Request): Promise<Response> {
  let username: string, password: string;
  try {
    ({ username, password } = await request.json() as { username: string; password: string; });
  } catch {
    return json({ error: "username and password required" }, 400);
  }
  try {
    if (!username || !password) {
      return json({ error: "username and password required" }, 400);
    }
    const user = await validateCredentials(username, password);
    if (!user) {
      return json({ error: "Invalid credentials" }, 401);
    }
    const userRow = await getUserById(user.id!);
    if (!userRow) return json({ error: "Login failed" }, 500);
    return sessionResponse(request, userRow);
  } catch (error) {
    networkLogger.error(error)
    return json({ error: "Login failed" }, 500);
  }
}

// POST /users/refresh - Exchange refresh token (cookie or body) for a new pair
export async function refresh(request: Request): Promise<Response> {
  const refreshToken = await getRefreshTokenFromRequest(request);
  if (!refreshToken) {
    return json({ error: "Refresh token required" }, 400);
  }
  const rotated = await rotateRefreshToken(request, refreshToken);
  if (rotated instanceof Response) return rotated;
  // First refresh under the new system also registers this browser as a device.
  const hasDevice = await getDeviceFromCookie(request);
  if (!hasDevice) {
    const resolved = await resolveDeviceForUser(request, rotated.user.id);
    const headers = new Headers({ "Content-Type": "application/json", "Access-Control-Allow-Origin": config.FRONTEND_URL as string });
    appendCookie(headers, accessCookieHeader(rotated.pair.accessToken));
    appendCookie(headers, refreshCookieHeader(rotated.pair.refreshToken));
    if (resolved.secret) appendCookie(headers, deviceCookieHeader(resolved.secret));
    return new Response(JSON.stringify({
      user: toPublicUser(rotated.user),
      tokenType: "Bearer",
      expiresIn: config.ACCESS_TTL_SECONDS,
    }), { headers });
  }
  return pairResponse(rotated.user, rotated.pair);
}

// POST /users/logout - Revoke current refresh token, clear all auth cookies
export async function logout(request: Request): Promise<Response> {
  const headers = new Headers({ "Content-Type": "application/json" });
  try {
    const refreshToken = await getRefreshTokenFromRequest(request);
    if (refreshToken) {
      try {
        const payload = await verifyRefreshToken(refreshToken);
        await revokeToken(payload.jti as string);
      } catch { /* expired/invalid refresh token: still clear cookies below */ }
    }
    const device = await getDeviceFromCookie(request);
    if (device) {
      await db.update(devicesTable).set({ revokedAt: new Date().toISOString() }).where(eq(devicesTable.id, device.id));
    }
  } catch (error) {
    networkLogger.error(error);
  }
  clearAuthCookies(headers);
  clearDeviceCookie(headers);
  return new Response(JSON.stringify({ message: "Logged out successfully" }), { headers });
}

// GET /users/me - current user for a valid access token (cookie or Bearer)
export const getMe = withAuth(async (request: AuthenticatedRequest): Promise<Response> => {
  const user = await userFromPayload(request.user);
  if (!user) return json({ error: "User not found" }, 404);
  return json({ user: toPublicUser(user) });
});

// POST /users/link-password - set username+password on the signed-in
// (typically device) account so it can be used to log in anywhere.
export const linkPassword = withAuth(async (request: AuthenticatedRequest): Promise<Response> => {
  let username: string, password: string;
  try {
    ({ username, password } = await request.json() as { username: string; password: string; });
  } catch {
    return json({ error: "Username and password required" }, 400);
  }
  if (!username || !password) return json({ error: "Username and password required" }, 400);
  if (password.length < 8) return json({ error: "Password must be at least 8 characters" }, 400);

  const user = await userFromPayload(request.user);
  if (!user) return json({ error: "User not found" }, 404);

  const clash = await getUserByUsername(username);
  if (clash && clash.id !== user.id) {
    return json({ error: "Username already taken" }, 409);
  }

  const hashed = await bcrypt.hash(password, config.SALT_ROUNDS);
  await db.run(sql`PRAGMA foreign_keys=OFF`);
  try {
    if (user.username !== username) {
      await db.update(resourcesTable).set({ owner: username }).where(eq(resourcesTable.owner, user.username));
    }
    await db.update(usersTable)
      .set({ username, password: hashed, kind: "password" })
      .where(eq(usersTable.id, user.id));
  } finally {
    await db.run(sql`PRAGMA foreign_keys=ON`);
  }
  const updated = await getUserById(user.id);
  if (!updated) return json({ error: "Failed to link credentials" }, 500);
  return sessionResponse(request, updated, { resolveDevice: false });
});

// ---------- device-first bootstrap ----------

const deviceCreations = new Map<string, number[]>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (deviceCreations.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  deviceCreations.set(ip, recent);
  return recent.length >= 10;
}
function recordDeviceCreation(ip: string): void {
  const list = deviceCreations.get(ip) ?? [];
  list.push(Date.now());
  deviceCreations.set(ip, list);
}

/**
 * POST /api/auth/device - silently establish/recognize a device session.
 * Known device cookie -> fresh pair for that device's user.
 * Valid refresh cookie -> rotate (and register the device).
 * Neither -> create a new anonymous device user.
 */
export async function bootstrapDevice(request: Request): Promise<Response> {
  try {
    const device = await getDeviceFromCookie(request);
    if (device) {
      const user = await getUserById(device.userId);
      if (user) {
        // Single live family per device: revoke this device's older tokens.
        await db.update(refreshTokensTable)
          .set({ revokedAt: new Date().toISOString() })
          .where(eq(refreshTokensTable.deviceId, device.id));
        await db.update(devicesTable)
          .set({ lastSeenAt: new Date().toISOString() })
          .where(eq(devicesTable.id, device.id));
        return sessionResponse(request, user, { deviceId: device.id, resolveDevice: false });
      }
    }

    const refreshToken = refreshTokenFromCookieOnly(request);
    if (refreshToken) {
      const rotated = await rotateRefreshToken(request, refreshToken);
      if (!(rotated instanceof Response)) {
        return sessionResponse(request, rotated.user, { familyId: rotated.pair.familyId, deviceId: rotated.pair.deviceId });
      }
    }

    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (rateLimited(ip)) {
      return json({ error: "Too many new devices. Please log in instead." }, 429);
    }
    recordDeviceCreation(ip);

    let username = `device_${crypto.randomUUID().slice(0, 8)}`;
    while (await getUserByUsername(username)) {
      username = `device_${crypto.randomUUID().slice(0, 8)}`;
    }
    const [user] = await db.insert(usersTable).values({ username, kind: "device", password: null }).returning();
    const { device: newDevice, secret } = await createDevice(user!.id, request);
    return sessionResponse(request, user!, { deviceId: newDevice.id, resolveDevice: false, extraHeaders: (h) => appendCookie(h, deviceCookieHeader(secret)) });
  } catch (error) {
    networkLogger.error(error);
    return json({ error: "Failed to establish device session" }, 500);
  }
}

function refreshTokenFromCookieOnly(request: Request): string | undefined {
  return parseCookies(REFRESH_COOKIE, request);
}

// ---------- Google OAuth (login + device linking) ----------

const googleClient = new OAuth2Client(
  config.GOOGLE_CLIENT_ID!,
  "https://accounts.google.com/o/oauth2/v2/auth",
  "https://oauth2.googleapis.com/token",
  { redirectURI: `${config.FRONTEND_URL}/` }
)

async function signLinkCookie(user: UserRow): Promise<string> {
  return new SignJWT({ sub: user.username, uid: user.id, type: "oauth-link" })
    .setProtectedHeader({ alg: config.HASH_ALG })
    .setIssuedAt()
    .setIssuer(config.JWT_ISSUER)
    .setAudience(config.JWT_AUDIENCE)
    .setExpirationTime("5m")
    .sign(access_secret);
}

async function userFromLinkCookie(request: Request): Promise<UserRow | undefined> {
  const raw = parseCookies(OAUTH_LINK_COOKIE, request);
  if (!raw) return undefined;
  try {
    const { payload } = await jwtVerify(raw, access_secret, { issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE });
    if (payload.type !== "oauth-link") return undefined;
    return userFromPayload(payload as { sub: string; uid?: number });
  } catch {
    return undefined;
  }
}

async function currentUserFromRequest(request: Request): Promise<UserRow | undefined> {
  const token = getAccessToken(request);
  if (token) {
    try {
      return await userFromPayload(await verifyAccessToken(token));
    } catch { /* fall through to device cookie */ }
  }
  const device = await getDeviceFromCookie(request);
  if (device) return getUserById(device.userId);
  return undefined;
}

export async function getRedirectUrl(request?: Request): Promise<Response> {
  const state = generateState()
  const url = await googleClient.createAuthorizationURL({
    state,
    scopes: ["openid", "profile", "email"],
  })
  const headers = new Headers({ "Content-Type": "application/json" });
  // Secure flag is added by serializeCookie based on environment.
  const { serializeCookie } = await import("../utils/cookies");
  appendCookie(headers, serializeCookie(OAUTH_STATE_COOKIE, state, { maxAge: 300, path: "/" }));
  if (request) {
    const linkUser = await currentUserFromRequest(request);
    if (linkUser) {
      appendCookie(headers, serializeCookie(OAUTH_LINK_COOKIE, await signLinkCookie(linkUser), { maxAge: 300, path: "/api" }));
    }
  }
  return new Response(JSON.stringify({ redirectUrl: url.toString() }), { headers });
}

/**
 * Find the account a Google identity belongs to. Exact ID match first.
 * Accounts created before googleOauthId became text stored Google's
 * 21-digit ID in an integer column, where it overflowed int64 and was
 * rounded (the migration's CAST preserved e.g. "1.17534479513568e+20"),
 * so an exact match can never find them. For those lossy rows, fall back
 * to a numeric comparison with a relative tolerance (distinct Google IDs
 * differ far earlier than 1e-9 relative), then to a verified email match
 * when the stored ID is missing or lossy. Fuzzy/email hits heal the row
 * back to the exact Google ID so later logins match exactly.
 */
async function findGoogleUser(googleId: string, email?: string | null): Promise<UserRow | undefined> {
  const [exact] = await db.select().from(usersTable)
    .where(eq(usersTable.googleOauthId, googleId)).limit(1);
  if (exact) return exact;

  const linked = await db.select().from(usersTable)
    .where(isNotNull(usersTable.googleOauthId));
  const incoming = Number(googleId);
  const isLossy = (stored: string) => !/^\d+$/.test(stored);

  if (Number.isFinite(incoming) && incoming !== 0) {
    for (const row of linked) {
      const stored = row.googleOauthId!;
      if (!isLossy(stored)) continue;
      const storedNum = Number(stored);
      if (!Number.isFinite(storedNum)) continue;
      if (Math.abs(storedNum - incoming) / Math.abs(incoming) < 1e-9) {
        await db.update(usersTable).set({ googleOauthId: googleId }).where(eq(usersTable.id, row.id));
        return { ...row, googleOauthId: googleId };
      }
    }
  }

  if (email) {
    const match = linked.find((u) => u.email?.toLowerCase() === email.toLowerCase());
    if (match && (!match.googleOauthId || isLossy(match.googleOauthId))) {
      await db.update(usersTable).set({ googleOauthId: googleId }).where(eq(usersTable.id, match.id));
      return { ...match, googleOauthId: googleId };
    }
  }
  return undefined;
}

/** Google display name as username, suffixed until free (ignoring excludeUserId). */
async function uniqueUsernameFromName(name: string, excludeUserId?: number): Promise<string> {
  let username = name;
  for (let attempts = 0; attempts < 10; attempts++) {
    const clash = await getUserByUsername(username);
    if (!clash || clash.id === excludeUserId) return username;
    username = `${name}-${crypto.randomUUID().slice(0, 6)}`;
  }
  return username;
}

async function mergeUsers(canonical: UserRow, orphan: UserRow): Promise<UserRow> {
  if (canonical.id === orphan.id) return canonical;
  await db.run(sql`PRAGMA foreign_keys=OFF`);
  try {
    await db.update(resourcesTable).set({ owner: canonical.username }).where(eq(resourcesTable.owner, orphan.username));
    await db.update(devicesTable).set({ userId: canonical.id }).where(eq(devicesTable.userId, orphan.id));
    await db.update(refreshTokensTable).set({ userId: canonical.id }).where(eq(refreshTokensTable.userId, orphan.id));
    await db.delete(usersTable).where(eq(usersTable.id, orphan.id));
  } finally {
    await db.run(sql`PRAGMA foreign_keys=ON`);
  }
  return (await getUserById(canonical.id)) ?? canonical;
}

export async function googleOAuthCallback(req: Request): Promise<Response> {
  const url = new URL(req.url)
  const code = url.searchParams.get("code")
  const state = url.searchParams.get("state")
  const cookieState = parseCookies(OAUTH_STATE_COOKIE, req)
  if (!code) {
    return Response.json({ error: "Google OAuth callback failed, code not found" }, { status: 400 })
  }
  if (!state || !cookieState) {
    return Response.json({ error: "Google OAuth callback failed, State cookie not found" }, { status: 400 })
  }
  if (state !== cookieState) {
    return Response.json({ error: "Google OAuth callback failed, state mismatch" }, { status: 400 })
  }
  const token = await googleClient.validateAuthorizationCode(code, {
    credentials: config.GOOGLE_CLIENT_SECRET,
    authenticateWith: "request_body",
  })
  const res = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${token.access_token}` },
  }).then(r => r.json()).catch(err => {
    networkLogger.error("error fetching user info", err)
    return null
  })

  if (!res || !(res as GoogleUser).id) {
    return Response.json({ error: "Google OAuth callback failed" }, { status: 500 })
  }
  const { name, id, email } = res as GoogleUser
  const googleId = String(id)

  const googleUser = await findGoogleUser(googleId, email);

  const linkUser = await userFromLinkCookie(req);
  let target: UserRow;

  if (linkUser && (!googleUser || googleUser.id === linkUser.id)) {
    // Attach Google to the current (device) account; resources stay put.
    const [updated] = await db.update(usersTable)
      .set({ googleOauthId: googleId, email: email ?? linkUser.email, kind: "google" })
      .where(eq(usersTable.id, linkUser.id)).returning();
    target = updated!;
    // A generated device_xxxx username is not an identity — adopt the
    // Google display name so the account shows the person, and carry the
    // device account's resources over to the new name.
    if (name && /^device_[0-9a-f]{8}$/.test(target.username)) {
      const newUsername = await uniqueUsernameFromName(name, target.id);
      if (newUsername !== target.username) {
        await db.run(sql`PRAGMA foreign_keys=OFF`);
        try {
          await db.update(resourcesTable).set({ owner: newUsername }).where(eq(resourcesTable.owner, target.username));
          await db.update(usersTable).set({ username: newUsername }).where(eq(usersTable.id, target.id));
        } finally {
          await db.run(sql`PRAGMA foreign_keys=ON`);
        }
        target = (await getUserById(target.id)) ?? target;
      }
    }
  } else if (linkUser && googleUser) {
    // This Google account already exists separately: merge the device
    // account's resources/devices/sessions into it.
    target = await mergeUsers(googleUser, linkUser);
  } else if (googleUser) {
    if (email && googleUser.email !== email) {
      await db.update(usersTable).set({ email }).where(eq(usersTable.id, googleUser.id));
    }
    target = googleUser;
  } else {
    const username = await uniqueUsernameFromName(name);
    const [created] = await db.insert(usersTable)
      .values({ username, kind: "google", password: null, googleOauthId: googleId, email: email ?? null })
      .returning();
    target = created!;
  }

  return sessionResponse(req, target, {
    extraHeaders: (h) => {
      appendCookie(h, clearCookie(OAUTH_STATE_COOKIE, "/"));
      appendCookie(h, clearCookie(OAUTH_LINK_COOKIE, "/api"));
    },
  });
}
