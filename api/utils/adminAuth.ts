import { eq } from "drizzle-orm";
import { db } from "../db";
import { usersTable } from "../db/schema";
import { type AuthenticatedRequest, withAuth } from "./token_gen";

/**
 * Requires a valid access token and a current admin role in the database.
 *
 * The role is deliberately loaded per request instead of trusted from the JWT,
 * allowing role revocation to take effect immediately.
 */
export function withAdminAuth(
  handler: (request: AuthenticatedRequest) => Promise<Response>,
): (request: Request) => Promise<Response> {
  return withAuth(async (request) => {
    const username = request.user.sub;
    const [user] = await db
      .select({ role: usersTable.role })
      .from(usersTable)
      .where(eq(usersTable.username, username))
      .limit(1);

    if (user?.role !== "admin") {
      return Response.json({ error: "Admin access required" }, { status: 403 });
    }

    return handler(request);
  });
}
