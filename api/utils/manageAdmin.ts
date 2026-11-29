import { eq } from "drizzle-orm";
import { db } from "../db";
import { usersTable } from "../db/schema";

type AdminAction = "grant" | "revoke";
type UserRole = "admin" | "user";

function roleForAction(action: AdminAction): UserRole {
  return action === "grant" ? "admin" : "user";
}

/**
 * Changes the role of an existing user. This is deliberately only called by
 * the operator CLI; no public route exposes role assignment.
 */
export async function setAdminRole(
  username: string,
  action: AdminAction,
): Promise<boolean> {
  const changedUsers = await db
    .update(usersTable)
    .set({ role: roleForAction(action) })
    .where(eq(usersTable.username, username))
    .returning({ id: usersTable.id });

  return changedUsers.length === 1;
}

function usage(): string {
  return "Usage: bun run admin:(grant|revoke) -- <username>";
}

async function main(): Promise<void> {
  const [action, username, ...extraArgs] = Bun.argv.slice(2);
  if (
    (action !== "grant" && action !== "revoke") ||
    !username ||
    extraArgs.length > 0
  ) {
    console.error(usage());
    process.exitCode = 1;
    return;
  }

  const updated = await setAdminRole(username, action);
  if (!updated) {
    console.error("No matching user was found; no role was changed.");
    process.exitCode = 1;
    return;
  }

  console.info(action === "grant" ? "Admin role granted." : "Admin role revoked.");
}

if (import.meta.main) {
  await main();
}
