// Refresh token storage with rotation and revocation support.
// Persisted in SQLite (refresh_tokens_table) so sessions survive API
// restarts/redeploys. Only a SHA-256 hash of each token's jti is stored.

import { and, desc, eq, gt, isNull, lt } from "drizzle-orm";
import { db } from "../db";
import { refreshTokensTable } from "../db/schema";
import { config } from "../config";

export interface StoredToken {
  tokenId: string; // jti (unhashed, for internal use only)
  userId: number;
  familyId: string; // Groups tokens from same login session
  deviceId: number | null;
  deviceInfo: string; // User-Agent for session management
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  replacedByJtiHash: string | null;
  revoked: boolean;
}

export function hashTokenId(tokenId: string): string {
  return new Bun.CryptoHasher("sha256").update(tokenId).digest("hex");
}

function toStoredToken(row: typeof refreshTokensTable.$inferSelect, jti?: string): StoredToken {
  return {
    tokenId: jti ?? row.jtiHash,
    userId: row.userId,
    familyId: row.familyId,
    deviceId: row.deviceId,
    deviceInfo: row.deviceInfo,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    replacedByJtiHash: row.replacedByJtiHash,
    revoked: row.revokedAt !== null,
  };
}

// Store a new refresh token
export async function storeRefreshToken(params: {
  tokenId: string;
  userId: number;
  familyId: string;
  deviceInfo: string;
  deviceId?: number | null;
  expiresAt?: string;
}): Promise<void> {
  const expiresAt = params.expiresAt ?? new Date(Date.now() + config.REFRESH_TTL_DAYS * 86400_000).toISOString();
  await db.insert(refreshTokensTable).values({
    jtiHash: hashTokenId(params.tokenId),
    userId: params.userId,
    familyId: params.familyId,
    deviceId: params.deviceId ?? null,
    deviceInfo: params.deviceInfo,
    expiresAt,
  });
}

// Get stored token by jti
export async function getStoredToken(tokenId: string): Promise<StoredToken | undefined> {
  const [row] = await db.select()
    .from(refreshTokensTable)
    .where(eq(refreshTokensTable.jtiHash, hashTokenId(tokenId)))
    .limit(1);
  return row ? toStoredToken(row, tokenId) : undefined;
}

// Revoke a single token, optionally recording which token replaced it
// (used by the refresh grace window for lost-response / multi-tab races).
export async function revokeToken(tokenId: string, replacedByTokenId?: string): Promise<boolean> {
  const result = await db.update(refreshTokensTable)
    .set({
      revokedAt: new Date().toISOString(),
      ...(replacedByTokenId ? { replacedByJtiHash: hashTokenId(replacedByTokenId) } : {}),
    })
    .where(eq(refreshTokensTable.jtiHash, hashTokenId(tokenId)));
  return (result.changes ?? 0) > 0;
}

// Revoke all live tokens in a family (for reuse detection)
export async function revokeTokenFamily(familyId: string): Promise<void> {
  await db.update(refreshTokensTable)
    .set({ revokedAt: new Date().toISOString() })
    .where(and(eq(refreshTokensTable.familyId, familyId), isNull(refreshTokensTable.revokedAt)));
}

// Revoke all tokens for a user (logout everywhere)
export async function revokeAllUserTokens(userId: number): Promise<void> {
  await db.update(refreshTokensTable)
    .set({ revokedAt: new Date().toISOString() })
    .where(and(eq(refreshTokensTable.userId, userId), isNull(refreshTokensTable.revokedAt)));
}

// Get all active sessions for a user, newest first
export async function getUserSessions(userId: number): Promise<StoredToken[]> {
  const now = new Date().toISOString();
  const rows = await db.select()
    .from(refreshTokensTable)
    .where(and(
      eq(refreshTokensTable.userId, userId),
      isNull(refreshTokensTable.revokedAt),
      gt(refreshTokensTable.expiresAt, now),
    ))
    .orderBy(desc(refreshTokensTable.createdAt));
  return rows.map((r) => toStoredToken(r));
}

// Cleanup expired tokens (call periodically). Revoked rows are kept a
// while for reuse detection; only expired rows are pruned here.
export async function cleanupExpiredTokens(): Promise<number> {
  const now = new Date().toISOString();
  const deleted = await db.delete(refreshTokensTable)
    .where(lt(refreshTokensTable.expiresAt, now))
    .returning({ id: refreshTokensTable.id });
  return deleted.length;
}
