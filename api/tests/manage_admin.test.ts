import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { usersTable } from "../db/schema";
import { setAdminRole } from "../utils/manageAdmin";

const username = `manage-admin-${crypto.randomUUID()}`;

beforeAll(async () => {
  await db.insert(usersTable).values({
    username,
    password: "test-password",
    role: "user",
  });
});

afterAll(async () => {
  await db.delete(usersTable).where(eq(usersTable.username, username));
});

async function currentRole(): Promise<string | null> {
  const [user] = await db
    .select({ role: usersTable.role })
    .from(usersTable)
    .where(eq(usersTable.username, username));
  return user?.role ?? null;
}

describe("admin role management", () => {
  test("grants admin to an existing user", async () => {
    expect(await setAdminRole(username, "grant")).toBe(true);
    expect(await currentRole()).toBe("admin");
  });

  test("revokes admin from an existing user", async () => {
    expect(await setAdminRole(username, "revoke")).toBe(true);
    expect(await currentRole()).toBe("user");
  });

  test("does not change a role for an unknown user", async () => {
    expect(await setAdminRole(`missing-${crypto.randomUUID()}`, "grant")).toBe(false);
  });
});
