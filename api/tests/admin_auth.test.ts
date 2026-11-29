import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { usersTable } from "../db/schema";
import { authenticatedAdmin } from "../handlers/protected";
import { createAccessToken } from "../utils/jwt";

const suffix = crypto.randomUUID();
const adminUsername = `admin-auth-admin-${suffix}`;
const userUsername = `admin-auth-user-${suffix}`;

function requestWithToken(token?: string): Request {
  return new Request("http://localhost:3000/api/admin", {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

beforeAll(async () => {
  await db.insert(usersTable).values([
    { username: adminUsername, password: "test-password", role: "admin" },
    { username: userUsername, password: "test-password", role: "user" },
  ]);
});

afterAll(async () => {
  await db.delete(usersTable).where(eq(usersTable.username, adminUsername));
  await db.delete(usersTable).where(eq(usersTable.username, userUsername));
});

describe("admin authorization", () => {
  test("rejects a request without an access token", async () => {
    const response = await authenticatedAdmin(requestWithToken());
    expect(response.status).toBe(401);
  });

  test("rejects a request with an invalid access token", async () => {
    const response = await authenticatedAdmin(requestWithToken("not-a-token"));
    expect(response.status).toBe(401);
  });

  test("rejects an authenticated non-admin user", async () => {
    const token = await createAccessToken(userUsername);
    const response = await authenticatedAdmin(requestWithToken(token));
    expect(response.status).toBe(403);
  });

  test("allows an authenticated admin", async () => {
    const token = await createAccessToken(adminUsername);
    const response = await authenticatedAdmin(requestWithToken(token));
    expect(response.status).toBe(200);
  });

  test("denies an existing token after the admin role is revoked", async () => {
    const token = await createAccessToken(adminUsername);
    await db.update(usersTable)
      .set({ role: "user" })
      .where(eq(usersTable.username, adminUsername));

    const response = await authenticatedAdmin(requestWithToken(token));
    expect(response.status).toBe(403);
  });
});
