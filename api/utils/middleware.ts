import { verifyAccessToken, type TokenPayload } from "./jwt"
import { ACCESS_COOKIE, parseCookies } from "./cookies"



export interface AuthenticatedRequest extends Request {
  user: TokenPayload
}

/** Extract the presented access token: Bearer header first, then cookie. */
export function getAccessToken(request: Request): string | undefined {
  const authHeader = request.headers.get("Authorization")
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.substring(7).trim()
    if (token && token !== "undefined") return token
  }
  return parseCookies(ACCESS_COOKIE, request)
}

export async function authMiddleware(request: AuthenticatedRequest): Promise<AuthenticatedRequest | Response> {
  const token = getAccessToken(request)
  if (!token) {
    return Response.json(
      { error: "Authorization header missing" },
      { status: 401, headers: { "Content-Type": "application/json" } }
    )
  }
  try {
    const payload = await verifyAccessToken(token)
    request.user = payload
    return request
  } catch (err) {
    return Response.json(
      { error: "Invalid or expired token" },
      { status: 401, headers: { "Content-Type": "application/json" } }
    )
  }
}

export function withAuth(
  // this takes in a function to run if the request is authenticated and returns the
  // response after authenticating it
  handler: (req: AuthenticatedRequest, server?: Bun.Server<undefined>) => Promise<Response>
): (req: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    // if the request is not authenticated, this with return a 
    const res = await authMiddleware(request as AuthenticatedRequest);
    if (res instanceof Response) {
      return res
    }
    return handler(res)
  }
}
