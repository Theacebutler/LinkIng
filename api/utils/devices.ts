// Device recognition: a browser/device is identified by a long-lived
// HttpOnly cookie holding a random secret; only its SHA-256 hash is stored.

import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "../db";
import { devicesTable, usersTable } from "../db/schema";
import { DEVICE_COOKIE, parseCookies } from "./cookies";

export type DeviceRow = typeof devicesTable.$inferSelect;
export type UserRow = typeof usersTable.$inferSelect;

export function hashDeviceSecret(secret: string): string {
  return new Bun.CryptoHasher("sha256").update(secret).digest("hex");
}

export async function getDeviceFromCookie(request: Request): Promise<DeviceRow | undefined> {
  const secret = parseCookies(DEVICE_COOKIE, request);
  if (!secret) return undefined;
  const [row] = await db.select()
    .from(devicesTable)
    .where(and(eq(devicesTable.secretHash, hashDeviceSecret(secret)), isNull(devicesTable.revokedAt)))
    .limit(1);
  return row;
}

export async function createDevice(userId: number, request: Request): Promise<{ device: DeviceRow; secret: string }> {
  const secret = crypto.randomUUID();
  const userAgent = request.headers.get("User-Agent") ?? "Unknown";
  const [device] = await db.insert(devicesTable).values({
    userId,
    secretHash: hashDeviceSecret(secret),
    label: userAgent,
    userAgent,
  }).returning();
  return { device: device!, secret };
}

/**
 * Resolve the device for this request+user, creating (and returning the
 * secret for) a device row when the browser has none yet. If the browser's
 * known device belongs to a different user (e.g. someone else logged in on
 * this browser), the device row is reassigned to the now-signed-in user.
 */
export async function resolveDeviceForUser(
  request: Request,
  userId: number,
): Promise<{ device: DeviceRow; secret?: string }> {
  const existing = await getDeviceFromCookie(request);
  if (existing) {
    if (existing.userId !== userId) {
      await db.update(devicesTable)
        .set({ userId, lastSeenAt: new Date().toISOString() })
        .where(eq(devicesTable.id, existing.id));
      return { device: { ...existing, userId } };
    }
    await db.update(devicesTable)
      .set({ lastSeenAt: new Date().toISOString() })
      .where(eq(devicesTable.id, existing.id));
    return { device: existing };
  }
  const { device, secret } = await createDevice(userId, request);
  return { device, secret };
}

export async function getUserById(userId: number): Promise<UserRow | undefined> {
  const [row] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  return row;
}

export async function getUserByUsername(username: string): Promise<UserRow | undefined> {
  const [row] = await db.select().from(usersTable).where(eq(usersTable.username, username)).limit(1);
  return row;
}

export async function listUserDevices(userId: number): Promise<DeviceRow[]> {
  return db.select()
    .from(devicesTable)
    .where(and(eq(devicesTable.userId, userId), isNull(devicesTable.revokedAt)))
    .orderBy(desc(devicesTable.lastSeenAt));
}
