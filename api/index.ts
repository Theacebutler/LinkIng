import { apiResourcesOpts, apiAppleShortcutsPost, apiResourcesGetWithKey } from "./handlers/api_resources";
import { apiResourceScreenshotGetImage } from "./handlers/api_resources_screenshots";
import { getNumUsers } from "./handlers/admin_stats"

import { getUserKey, addResource, deleteResource, getResources, updateResource } from "./handlers/protected";
import { config } from "./config";
import { bootstrapDevice, getMe, googleOAuthCallback, getRedirectUrl as googleOAuthLogin, linkPassword, login, logout, refresh, register } from "./handlers/auth";
import { networkLogger } from "./utils/logger";

const PORT = config.PORT
const server = Bun.serve({
  port: PORT,
  routes: {
    "/api/admin": {
      GET: async () => {
        return await getNumUsers();
      }
    },
    "/api/users/register": {
      POST: async (req): Promise<Response> => {
        return await register(req)
      },
    },
    "/api/users/login": {
      POST: async (req): Promise<Response> => {
        return await login(req)
      }
    },
    "/api/users/refresh": {
      POST: async (req): Promise<Response> => {
        return await refresh(req)
      }
    },
    "/api/users/logout": {
      POST: async (req): Promise<Response> => {
        return await logout(req)
      }
    },
    "/api/users/get-key": {
      GET: async (req): Promise<Response> => {
        return await getUserKey(req)
      },
    },
    "/api/users/me": {
      GET: async (req): Promise<Response> => {
        return await getMe(req)
      },
    },
    "/api/users/link-password": {
      POST: async (req): Promise<Response> => {
        return await linkPassword(req)
      },
    },
    "/api/auth/device": {
      POST: async (req): Promise<Response> => {
        return await bootstrapDevice(req)
      },
    },

    "/api/auth/google/login": {
      GET: async (req) => {
        return await googleOAuthLogin(req)
      }
    },
    "/api/auth/google/callback": {
      GET: async (req) => {
        try {
          return await googleOAuthCallback(req)
        } catch (error) {
          networkLogger.error({ "Google OAuth callback error:": error })
          return Response.json({ error: "Google OAuth callback failed" }, { status: 400 })
        }
      }
    },

    "/api/resources": {
      GET: async (req) => {
        // the getResources function is assuming that the request is authenticated with a valid token
        return getResources(req)
      },
      POST: async (req): Promise<Response> => {
        return addResource(req);
      },
      PATCH: async (req): Promise<Response> => {
        return updateResource(req)
      },
      DELETE: async (req) => {
        return deleteResource(req)
      },
    },
    "/api/resources/api-key/": {
      GET: async (req): Promise<Response> => {
        return apiResourcesGetWithKey(req)
      }
    },
    "/api/resources/apple-shortcuts": {
      POST: async (req): Promise<Response> => {
        return apiAppleShortcutsPost(req);
      }
    },
    "/api/resources/screenshots/:id/image": {
      OPTIONS: () => apiResourcesOpts(),
      GET: async (req) => apiResourceScreenshotGetImage(req),
    },
  },
});

networkLogger.info(`API running at ${server.protocol}://${server.hostname}:${server.port}`);
