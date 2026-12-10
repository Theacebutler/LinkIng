import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { bootstrapDevice, linkPassword, login, refresh, register } from "../handlers/auth";
import { addResource, getResources } from "../handlers/protected";
import { verifyRefreshToken } from "../utils/jwt";
import { getStoredToken, hashTokenId } from "../utils/tokenStore";
import { db } from "../db";
import { refreshTokensTable } from "../db/schema";
import { cookieHeader, extractCookie } from "./testAuth";

const suffix = Math.random().toString(36).substring(7);
const TEST_USER = `refresh-user-${suffix}`;
const TEST_PASSWORD = "test-password";

function jsonRequest(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function loginFreshUser(): Promise<{ res: Response; cookies: string }> {
  await register(jsonRequest("http://localhost:3000/api/users/register", { username: TEST_USER, password: TEST_PASSWORD }));
  const res = await login(jsonRequest("http://localhost:3000/api/users/login", { username: TEST_USER, password: TEST_PASSWORD }));
  expect(res.status).toBe(200);
  return { res, cookies: cookieHeader(res) };
}

describe("refresh token flow", () => {
  test("refresh rotates the token and issues a working new pair", async () => {
    const { cookies } = await loginFreshUser();
    const res = await refresh(new Request("http://localhost:3000/api/users/refresh", {
      method: "POST",
      headers: { Cookie: cookies },
    }));
    expect(res.status).toBe(200);
    const data = await res.json() as { user: { username: string }; expiresIn: number };
    expect(data.user.username).toBe(TEST_USER);
    expect(data.expiresIn).toBe(900);
    const newRefresh = extractCookie(res, "refreshToken");
    expect(newRefresh).toBeDefined();
    const oldRefresh = cookies.match(/refreshToken=([^;]+)/)?.[1];
    expect(newRefresh).not.toBe(oldRefresh);
  });

  test("refresh token is persisted in the DB (survives restart)", async () => {
    const { cookies } = await loginFreshUser();
    const refreshToken = cookies.match(/refreshToken=([^;]+)/)?.[1]!;
    const payload = await verifyRefreshToken(refreshToken);
    // tokenStore reads come straight from SQLite, so a new "process"
    // (fresh queries) still finds the session minted before.
    const stored = await getStoredToken(payload.jti as string);
    expect(stored).toBeDefined();
    expect(stored!.revoked).toBe(false);
  });

  test("replaying a rotated token after the grace window revokes the family", async () => {
    const { cookies } = await loginFreshUser();
    const oldRefresh = cookies.match(/refreshToken=([^;]+)/)?.[1]!;
    const first = await refresh(new Request("http://localhost:3000/api/users/refresh", {
      method: "POST",
      headers: { Cookie: cookies },
    }));
    expect(first.status).toBe(200);
    const newRefresh = extractCookie(first, "refreshToken")!;

    // Pretend the first rotation happened long ago (outside the 30s grace).
    const oldPayload = await verifyRefreshToken(oldRefresh);
    await db.update(refreshTokensTable)
      .set({ revokedAt: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(refreshTokensTable.jtiHash, hashTokenId(oldPayload.jti as string)));

    const replay = await refresh(new Request("http://localhost:3000/api/users/refresh", {
      method: "POST",
      headers: { Cookie: `refreshToken=${oldRefresh}` },
    }));
    expect(replay.status).toBe(401);

    // The whole family (including the successor) is now revoked.
    const successor = await refresh(new Request("http://localhost:3000/api/users/refresh", {
      method: "POST",
      headers: { Cookie: `refreshToken=${newRefresh}` },
    }));
    expect(successor.status).toBe(401);
  });

  test("expired stored refresh tokens are rejected", async () => {
    const { cookies } = await loginFreshUser();
    const refreshToken = cookies.match(/refreshToken=([^;]+)/)?.[1]!;
    const payload = await verifyRefreshToken(refreshToken);
    await db.update(refreshTokensTable)
      .set({ expiresAt: new Date(Date.now() - 1000).toISOString() })
      .where(eq(refreshTokensTable.jtiHash, hashTokenId(payload.jti as string)));

    const res = await refresh(new Request("http://localhost:3000/api/users/refresh", {
      method: "POST",
      headers: { Cookie: `refreshToken=${refreshToken}` },
    }));
    expect(res.status).toBe(401);
  });

  test("refresh without any token is a 400", async () => {
    const res = await refresh(new Request("http://localhost:3000/api/users/refresh", { method: "POST" }));
    expect(res.status).toBe(400);
  });
});

describe("device-first bootstrap", () => {
  test("first visit creates a device user; return visit recognizes the same device", async () => {
    const first = await bootstrapDevice(new Request("http://localhost:3000/api/auth/device", {
      method: "POST",
      headers: { "User-Agent": "test-device" },
    }));
    expect(first.status).toBe(200);
    const firstData = await first.json() as { user: { id: number; kind: string; username: string } };
    expect(firstData.user.kind).toBe("device");
    const deviceCookie = extractCookie(first, "linking_device");
    expect(deviceCookie).toBeDefined();

    // Only the device cookie comes back (access/refresh cookies "lost"):
    // the same user must be recognized.
    const second = await bootstrapDevice(new Request("http://localhost:3000/api/auth/device", {
      method: "POST",
      headers: { Cookie: `linking_device=${deviceCookie}` },
    }));
    expect(second.status).toBe(200);
    const secondData = await second.json() as { user: { id: number; username: string } };
    expect(secondData.user.id).toBe(firstData.user.id);
    expect(secondData.user.username).toBe(firstData.user.username);
  });

  test("linking a password to a device user keeps its resources and enables login anywhere", async () => {
    const boot = await bootstrapDevice(new Request("http://localhost:3000/api/auth/device", {
      method: "POST",
      headers: { "User-Agent": "link-test-device" },
    }));
    const cookies = cookieHeader(boot);
    const deviceUser = (await boot.clone().json()) as { user: { id: number; username: string } };

    const addRes = await addResource(jsonRequest("http://localhost:3000/api/resources", {
      title: "device resource",
      resourceUrl: "https://example.com/device",
    }, { Cookie: cookies }));
    expect(addRes.status).toBe(200);

    const linkUser = `linked-${suffix}`;
    const linkRes = await linkPassword(jsonRequest("http://localhost:3000/api/users/link-password", {
      username: linkUser,
      password: "linked-password-1",
    }, { Cookie: cookies }));
    expect(linkRes.status).toBe(200);
    const linked = await linkRes.json() as { user: { id: number; username: string; kind: string } };
    expect(linked.user.id).toBe(deviceUser.user.id);
    expect(linked.user.username).toBe(linkUser);
    expect(linked.user.kind).toBe("password");

    // Logging in from a "different device" (no cookies) lands on the same user.
    const relogin = await login(jsonRequest("http://localhost:3000/api/users/login", {
      username: linkUser,
      password: "linked-password-1",
    }));
    expect(relogin.status).toBe(200);
    const reloginData = await relogin.json() as { user: { id: number } };
    expect(reloginData.user.id).toBe(deviceUser.user.id);

    const list = await getResources(new Request("http://localhost:3000/api/resources", {
      headers: { Cookie: cookieHeader(relogin) },
    }));
    const resources = await list.json() as { title: string }[];
    expect(resources.some((r) => r.title === "device resource")).toBe(true);
  });
});
