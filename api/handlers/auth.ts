import bcrypt from "bcrypt";
import { SignJWT, jwtVerify } from "jose";
import { config } from "../config";
import { createAccessToken, createRefreshToken, verifyRefreshToken, access_secret } from "../utils/jwt";
import { db } from "../db";
import { and, eq, isNotNull, isNull, ne } from "drizzle-orm";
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
 * Find all accounts that may belong to a Google identity. Exact ID matches
 * come first. Accounts created before googleOauthId became text stored
 * Google's 21-digit ID in an integer column, where it overflowed int64 and
 * was rounded (the migration's CAST preserved e.g. "1.17534479513568e+20"),
 * so an exact match can miss them. For those lossy rows, fall back to a
 * numeric comparison with a relative tolerance (distinct Google IDs differ
 * far earlier than 1e-9 relative). A verified email match is used only when
 * no ID-based candidates exist and the stored ID is missing or lossy, to
 * avoid merging two genuinely different Google accounts that share an email.
 */
async function findGoogleUserCandidates(googleId: string, email?: string | null): Promise<UserRow[]> {
  const linked = await db.select().from(usersTable)
    .where(isNotNull(usersTable.googleOauthId));
  const incoming = Number(googleId);
  const byId = new Map<number, UserRow>();
  const isLossy = (stored: string) => !/^\d+$/.test(stored);

  for (const row of linked) {
    const stored = row.googleOauthId!;
    if (stored === googleId) {
      byId.set(row.id, row);
      continue;
    }
    if (isLossy(stored) && Number.isFinite(incoming) && incoming !== 0) {
      const storedNum = Number(stored);
      if (Number.isFinite(storedNum) && Math.abs(storedNum - incoming) / Math.abs(incoming) < 1e-9) {
        byId.set(row.id, row);
      }
    }
  }

  if (byId.size === 0 && email) {
    for (const row of linked) {
      const stored = row.googleOauthId;
      if (row.email?.toLowerCase() === email.toLowerCase() && (!stored || isLossy(stored))) {
        byId.set(row.id, row);
      }
    }
  }
  return [...byId.values()];
}

function isGeneratedDeviceUsername(username: string): boolean {
  return /^device_[0-9a-f]{8}$/.test(username);
}

function pickCanonicalGoogleUser(candidates: UserRow[], linkUserId?: number): UserRow {
  return [...candidates].sort((a, b) => {
    const aDevice = isGeneratedDeviceUsername(a.username) ? 1 : 0;
    const bDevice = isGeneratedDeviceUsername(b.username) ? 1 : 0;
    if (aDevice !== bDevice) return aDevice - bDevice;
    if (linkUserId != null) {
      if (a.id === linkUserId && b.id !== linkUserId) return 1;
      if (b.id === linkUserId && a.id !== linkUserId) return -1;
    }
    return a.id - b.id;
  })[0]!;
}

/**
 * Collapse all rows belonging to the same Google identity into one canonical
 * account, healing its googleOauthId to the exact ID. This repairs the
 * corrupted state left by the pre-fix callback, where the exact Google ID was
 * attached to a throwaway device_xxxx row while the real legacy account kept a
 * lossy ID (different string, so both rows coexisted under the UNIQUE column).
 */
async function resolveGoogleUser(googleId: string, email?: string | null, linkUserId?: number): Promise<UserRow | undefined> {
  const candidates = await findGoogleUserCandidates(googleId, email);
  if (candidates.length === 0) return undefined;

  let canonical = pickCanonicalGoogleUser(candidates, linkUserId);
  for (const other of candidates) {
    if (other.id === canonical.id) continue;
    canonical = await mergeUsers(canonical, other);
  }

  const updates: Partial<typeof usersTable.$inferInsert> = {};
  if (canonical.googleOauthId !== googleId) updates.googleOauthId = googleId;
  if (email && canonical.email !== email) updates.email = email;
  if (Object.keys(updates).length > 0) {
    await db.update(usersTable).set(updates).where(eq(usersTable.id, canonical.id));
    canonical = (await getUserById(canonical.id)) ?? ({ ...canonical, ...updates } as UserRow);
  }
  return canonical;
}

function googleIdClusterKey(row: UserRow): string | null {
  const id = row.googleOauthId;
  if (!id) return null;
  const n = Number(id);
  if (Number.isFinite(n) && n !== 0) return `num:${n.toPrecision(15)}`;
  return null;
}

/**
 * One-off repair for users already corrupted by the pre-fix callback: scan for
 * Google-linked rows that belong to the same identity (a lossy/non-canonical ID
 * that numeric-matches another row's exact ID, or the same verified email where
 * an ID is missing/lossy) and merge them into a single canonical account.
 * Safe to run repeatedly; real logins also self-heal after the callback fix.
 */
export async function reconcileGoogleUsers(options?: { dryRun?: boolean }): Promise<
  Array<{ canonicalId: number; canonicalUsername: string; mergedIds: number[]; googleOauthId: string | null }>
> {
  const dryRun = options?.dryRun ?? false;
  const linked = await db.select().from(usersTable).where(isNotNull(usersTable.googleOauthId));
  const clusters = new Map<string, UserRow[]>();

  for (const row of linked) {
    const key = googleIdClusterKey(row);
    if (!key) continue;
    const group = clusters.get(key) ?? [];
    group.push(row);
    clusters.set(key, group);
  }

  // Also cluster by verified email when an ID is missing/lossy, but never group
  // rows that carry different canonical (exact digit) Google IDs.
  const byId = new Map(linked.map((r) => [r.id, r]));
  for (const row of linked) {
    const stored = row.googleOauthId;
    if (!row.email || (stored && /^\d+$/.test(stored))) continue;
    const key = `email:${row.email.toLowerCase()}`;
    const group = clusters.get(key) ?? [];
    group.push(row);
    clusters.set(key, group);
  }

  // Merge overlapping clusters (e.g. email bridges to an ID cluster).
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    const p = parent.get(x) ?? x;
    if (p !== x) parent.set(x, find(p));
    return parent.get(x) ?? x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const row of linked) parent.set(row.id, row.id);
  for (const group of clusters.values()) {
    for (let i = 1; i < group.length; i++) union(group[0]!.id, group[i]!.id);
  }

  const mergedGroups = new Map<number, number[]>();
  for (const row of linked) {
    const root = find(row.id);
    const group = mergedGroups.get(root) ?? [];
    group.push(row.id);
    mergedGroups.set(root, group);
  }

  const results: Array<{ canonicalId: number; canonicalUsername: string; mergedIds: number[]; googleOauthId: string | null }> = [];
  for (const ids of mergedGroups.values()) {
    const rows = ids.map((id) => byId.get(id)).filter((r): r is UserRow => !!r);
    if (rows.length < 2) continue;

    // Do not merge accounts that both have different canonical exact IDs.
    const exactIds = [...new Set(rows.map((r) => r.googleOauthId).filter((id): id is string => !!id && /^\d+$/.test(id)))];
    if (exactIds.length > 1) {
      console.warn("[reconcileGoogleUsers] skipping cluster with conflicting exact Google IDs", exactIds);
      continue;
    }

    const exactId = exactIds[0] ?? null;
    let canonical = pickCanonicalGoogleUser(rows);
    const mergedIds: number[] = [];

    if (dryRun) {
      for (const other of rows) {
        if (other.id !== canonical.id) mergedIds.push(other.id);
      }
      results.push({ canonicalId: canonical.id, canonicalUsername: canonical.username, mergedIds, googleOauthId: exactId ?? canonical.googleOauthId });
      continue;
    }

    for (const other of rows) {
      if (other.id === canonical.id) continue;
      canonical = await mergeUsers(canonical, other);
      mergedIds.push(other.id);
    }

    // Heal to the canonical exact ID (or keep the best available) after orphans
    // have released the unique value.
    const healId = exactId ?? rows.map((r) => r.googleOauthId).find((id): id is string => !!id && /^\d+$/.test(id)) ?? canonical.googleOauthId;
    if (healId && canonical.googleOauthId !== healId) {
      await db.update(usersTable).set({ googleOauthId: healId }).where(eq(usersTable.id, canonical.id));
      canonical = (await getUserById(canonical.id)) ?? canonical;
    }

    // Backfill verified email from any merged row if canonical lacks one.
    if (!canonical.email) {
      const email = rows.map((r) => r.email).find((e): e is string => !!e);
      if (email) {
        await db.update(usersTable).set({ email }).where(eq(usersTable.id, canonical.id));
        canonical = (await getUserById(canonical.id)) ?? canonical;
      }
    }

    results.push({ canonicalId: canonical.id, canonicalUsername: canonical.username, mergedIds, googleOauthId: canonical.googleOauthId });
  }

  return results;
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
    // Free unique values (googleOauthId, email) held by the orphan so the
    // canonical row can be healed to the exact identity after the merge.
    await db.update(usersTable).set({ googleOauthId: null, email: null }).where(eq(usersTable.id, orphan.id));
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

  const linkUser = await userFromLinkCookie(req);
  // Resolve and collapse every account that belongs to this Google identity
  // (including the corrupted lossy+exact duplicate split) before linking.
  const googleUser = await resolveGoogleUser(googleId, email, linkUser?.id);
  // The link user may have been merged away as a duplicate candidate.
  const liveLinkUser = linkUser ? ((await getUserById(linkUser.id)) ?? null) : null;
  let target: UserRow;

  if (liveLinkUser && (!googleUser || googleUser.id === liveLinkUser.id)) {
    // Attach Google to the current account (or keep the resolved account).
    const base = googleUser ?? liveLinkUser;
    // Free the exact Google ID if a duplicate row still holds it (it would
    // have been merged above, but be defensive against races/manual drift).
    await db.update(usersTable).set({ googleOauthId: null }).where(and(eq(usersTable.googleOauthId, googleId), ne(usersTable.id, base.id)));
    const [updated] = await db.update(usersTable)
      .set({ googleOauthId: googleId, email: email ?? base.email, kind: "google" })
      .where(eq(usersTable.id, base.id)).returning();
    target = updated ?? base;
    // A generated device_xxxx username is not an identity — adopt the
    // Google display name so the account shows the person, and carry the
    // device account's resources over to the new name.
    if (name && isGeneratedDeviceUsername(target.username)) {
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
  } else if (liveLinkUser && googleUser) {
    // This Google account already exists separately: merge the device
    // account's resources/devices/sessions into it.
    target = await mergeUsers(googleUser, liveLinkUser);
    if (email && target.email !== email) {
      await db.update(usersTable).set({ email }).where(eq(usersTable.id, target.id));
      target = (await getUserById(target.id)) ?? target;
    }
  } else if (googleUser) {
    // Either no link user, or the link user was already merged into the
    // canonical Google account during duplicate resolution.
    target = googleUser;
  } else {
    const username = await uniqueUsernameFromName(name);
    // A concurrent first-login for the same Google ID could win the insert.
    try {
      const [created] = await db.insert(usersTable)
        .values({ username, kind: "google", password: null, googleOauthId: googleId, email: email ?? null })
        .returning();
      target = created!;
    } catch {
      const raced = await resolveGoogleUser(googleId, email);
      if (!raced) throw new Error("Google OAuth user creation failed");
      target = raced;
    }
  }

  return sessionResponse(req, target, {
    extraHeaders: (h) => {
      appendCookie(h, clearCookie(OAUTH_STATE_COOKIE, "/"));
      appendCookie(h, clearCookie(OAUTH_LINK_COOKIE, "/api"));
    },
  });
}
