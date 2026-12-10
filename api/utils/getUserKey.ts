import { db } from "../db";
import { eq } from "drizzle-orm";
import { config } from "../config";
import { usersTable } from "../db/schema";
import type { AuthenticatedRequest } from "./middleware";


export default async function getUserKeyFromDB(req: AuthenticatedRequest): Promise<Response> {
  const username = req.user.sub
  const [userFromDB] = await db.select()
    .from(usersTable)
    .where(eq(usersTable.username, username))
    .limit(1)
    .execute()

  if (!userFromDB) {
    return new Response("User not found", {
      status: 404,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": config.FRONTEND_URL as string
      }
    })
  }
  return new Response(JSON.stringify(
    { key: userFromDB.key, owner: userFromDB.username }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": config.FRONTEND_URL as string
    }
  })
}
