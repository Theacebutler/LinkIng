import getUserKeyFromDB from "../utils/getUserKey";
import { withAuth, type AuthenticatedRequest } from "../utils/token_gen";
import { admin } from "./admin";
import { db } from "../db";
import { usersTable } from "../db/schema";
import { eq } from "drizzle-orm";
import { apiResourcesGet, apiResourcesPost, apiResourcesIdDelete, apiResourcesIdUpdate } from "./api_resources";

export const getUserKey = withAuth(
  async (request: AuthenticatedRequest): Promise<Response> => {
    return getUserKeyFromDB(request);
  }
)

export const getResources = withAuth(
  async (request: AuthenticatedRequest): Promise<Response> => {
    return apiResourcesGet(request);
  }
)

export const addResource = withAuth(
  async (request: AuthenticatedRequest): Promise<Response> => {
    return apiResourcesPost(request)
  }
)

export const updateResource = withAuth(
  async (request: AuthenticatedRequest): Promise<Response> => {
    return apiResourcesIdUpdate(request)
  }
)
export const deleteResource = withAuth(
  async (request: AuthenticatedRequest): Promise<Response> => {
    return apiResourcesIdDelete(request)
  }
)

export const authenticatedAdmin = withAuth(
  async (request: AuthenticatedRequest): Promise<Response> => {
    const owner = request.user?.sub
    if (!owner) {
      return Response.json({ error: "owner is required" }, 400);
    }
    const isAdmin = (await db.select().from(usersTable).where(eq(usersTable.username, owner)).limit(1))[0]?.role === "admin"
    if (!isAdmin) {
      return new Response("Unauthorized", { status: 401 })
    }
    return admin()
  }
)

