import { describe, expect, test, mock, beforeAll, afterAll } from "bun:test";

mock.module("oslo/oauth2", () => ({
  generateState: () => "test-state-abc123",
  OAuth2Client: class {
    constructor() { }
    async createAuthorizationURL(opts: { state: string; scopes: string[] }) {
      return new URL(
        `https://accounts.google.com/o/oauth2/v2/auth?state=${opts.state}&client_id=test`
      );
    }
    async validateAuthorizationCode() {
      return { access_token: "mocked-google-token" };
    }
  },
}));

import { bootstrapDevice, getRedirectUrl, googleOAuthCallback } from "../handlers/auth";
import { extractCookie } from "./testAuth";
import { parseCookies } from "../utils/cookies";

const OAUTH_TEST_USER = `oauth-test-${Math.random().toString(36).substring(7)}`;
const originalFetch = globalThis.fetch;

function extractCookieValue(setCookie: string | null, name: string): string | null {
  if (!setCookie) return null;
  const parts = setCookie.split("; ");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx > -1 && part.slice(0, eqIdx) === name) return part.slice(eqIdx + 1);
  }
  return null;
}

describe("parseCookies utility", () => {
  test("extracts cookie by name from Cookie header", () => {
    const req = new Request("http://localhost", {
      headers: { Cookie: "oauth_state=test-value; other=val" },
    });
    expect(parseCookies("oauth_state", req)).toBe("test-value");
  });

  test("returns undefined when no Cookie header", () => {
    const req = new Request("http://localhost");
    expect(parseCookies("oauth_state", req)).toBeUndefined();
  });

  test("returns undefined when cookie name not found", () => {
    const req = new Request("http://localhost", {
      headers: { Cookie: "some_other=value" },
    });
    expect(parseCookies("oauth_state", req)).toBeUndefined();
  });

  test("handles multiple cookies and picks the correct one", () => {
    const req = new Request("http://localhost", {
      headers: { Cookie: "a=1; b=2; oauth_state=target; c=3" },
    });
    expect(parseCookies("oauth_state", req)).toBe("target");
  });
});

describe("getRedirectUrl", () => {
  test("returns 200 with redirectUrl in body", async () => {
    const res = await getRedirectUrl();
    expect(res.status).toBe(200);

    const data = await res.json() as { redirectUrl: string };
    expect(data.redirectUrl).toBeDefined();
    expect(data.redirectUrl).toContain("https://accounts.google.com");
    expect(data.redirectUrl).toContain("test-state-abc123");
  });

  test("sets Set-Cookie header with oauth_state and security flags", async () => {
    const res = await getRedirectUrl();
    const setCookie = res.headers.get("Set-Cookie");
    expect(setCookie).toContain("oauth_state=test-state-abc123");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=300");
  });
});

describe("googleOAuthCallback error paths", () => {
  test("returns 400 when code is missing", async () => {
    const req = new Request("http://localhost:5173/");
    const res = await googleOAuthCallback(req);
    expect(res.status).toBe(400);
    const data = await res.json() as { error: string };
    expect(data.error).toContain("code");
  });

  test("returns 400 when state param is missing (cookie present)", async () => {
    const req = new Request("http://localhost:5173/?code=some-code", {
      headers: { Cookie: "oauth_state=test-state-abc123" },
    });
    const res = await googleOAuthCallback(req);
    expect(res.status).toBe(400);
  });

  test("returns 400 when cookie is missing (state param present)", async () => {
    const req = new Request("http://localhost:5173/?code=some-code&state=test-state-abc123");
    const res = await googleOAuthCallback(req);
    expect(res.status).toBe(400);
  });

  test("returns 400 when state param does not match cookie", async () => {
    const req = new Request(
      "http://localhost:5173/?code=some-code&state=wrong-state",
      { headers: { Cookie: "oauth_state=test-state-abc123" } },
    );
    const res = await googleOAuthCallback(req);
    expect(res.status).toBe(400);
    const data = await res.json() as { error: string };
    expect(data.error).toContain("mismatch");
  });
});

describe("googleOAuthCallback success path", () => {
  beforeAll(() => {
    const mockFetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      if (url.toString().includes("googleapis.com")) {
        return new Response(
          JSON.stringify({
            id: `g-${OAUTH_TEST_USER}`,
            name: OAUTH_TEST_USER,
            given_name: "Test",
            family_name: "User",
            picture: "",
          }),
        );
      }
      return new Response("{}");
    });
    globalThis.fetch = mockFetch as unknown as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  test("returns 200 with user, tokenType, expiresIn and HttpOnly token cookies", async () => {
    const req = new Request(
      "http://localhost:5173/?code=valid-code&state=test-state-abc123",
      { headers: { Cookie: "oauth_state=test-state-abc123" } },
    );
    const res = await googleOAuthCallback(req);
    expect(res.status).toBe(200);
    const data = await res.json() as {
      user: { username: string };
      tokenType: string;
      expiresIn: number;
    };
    expect(data.user.username).toBe(OAUTH_TEST_USER);
    expect((data as any).accessToken).toBeUndefined();
    expect(data.tokenType).toBe("Bearer");
    expect(data.expiresIn).toBe(900);
    const setCookieHeader = res.headers.get("Set-Cookie") ?? "";
    expect(setCookieHeader).toContain("accessToken=");
    expect(setCookieHeader).toContain("refreshToken=");
    expect(setCookieHeader).toContain("HttpOnly");
  });

  test("clears oauth_state cookie on success via Max-Age=0", async () => {
    const req = new Request(
      "http://localhost:5173/?code=valid-code&state=test-state-abc123",
      { headers: { Cookie: "oauth_state=test-state-abc123" } },
    );
    const res = await googleOAuthCallback(req);
    const setCookie = res.headers.get("Set-Cookie");
    expect(setCookie).toContain("oauth_state=");
    expect(setCookie).toContain("Max-Age=0");
  });
});

describe("end-to-end OAuth state flow", () => {
  const E2E_USER = `oauth-e2e-${Math.random().toString(36).substring(7)}`;

  beforeAll(() => {
    const mockFetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      if (url.toString().includes("googleapis.com")) {
        return new Response(
          JSON.stringify({ id: `g-${E2E_USER}`, name: E2E_USER }),
        );
      }
      return new Response("{}");
    });
    globalThis.fetch = mockFetch as unknown as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  test("getRedirectUrl returns state cookie -> callback with matching state succeeds", async () => {
    const redirectRes = await getRedirectUrl();
    expect(redirectRes.status).toBe(200);
    const setCookie = redirectRes.headers.get("Set-Cookie");
    expect(setCookie).toBeDefined();

    const state = extractCookieValue(setCookie, "oauth_state");
    expect(state).toBe("test-state-abc123");

    const callbackReq = new Request(
      `http://localhost:5173/?code=matching-code&state=${state}`,
      { headers: { Cookie: `oauth_state=${state}` } },
    );
    const callbackRes = await googleOAuthCallback(callbackReq);
    expect(callbackRes.status).toBe(200);
    const data = await callbackRes.json() as { user: { username: string } };
    expect(data.user.username).toBe(E2E_USER);
  });

  test("callback rejects when state cookie is tampered with", async () => {
    const callbackReq = new Request(
      "http://localhost:5173/?code=matching-code&state=tampered-state",
      { headers: { Cookie: "oauth_state=test-state-abc123" } },
    );
    const callbackRes = await googleOAuthCallback(callbackReq);
    expect(callbackRes.status).toBe(400);
    const data = await callbackRes.json() as { error: string };
    expect(data.error).toContain("mismatch");
  });
});

describe("Google linking to a device account", () => {
  const LINK_USER = `oauth-link-${Math.random().toString(36).substring(7)}`;
  const originalFetch2 = globalThis.fetch;

  beforeAll(() => {
    globalThis.fetch = mock(async (url: string | URL | Request) => {
      if (url.toString().includes("googleapis.com")) {
        return new Response(JSON.stringify({
          id: `g-${LINK_USER}`,
          name: LINK_USER,
          email: "linker@example.com",
          given_name: "Link",
          family_name: "User",
          picture: "",
        }));
      }
      return new Response("{}");
    }) as unknown as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch2;
  });

  test("callback attaches Google to the device user instead of creating a new account", async () => {
    const boot = await bootstrapDevice(new Request("http://localhost:3000/api/auth/device", {
      method: "POST",
      headers: { "User-Agent": "google-link-device" },
    }));
    const deviceData = await boot.clone().json() as { user: { id: number; kind: string } };
    expect(deviceData.user.kind).toBe("device");
    const cookies = extractCookie(boot, "linking_device");

    const redirectRes = await getRedirectUrl(new Request("http://localhost:3000/api/auth/google/login", {
      headers: { Cookie: `linking_device=${cookies}` },
    }));
    const linkCookie = extractCookie(redirectRes, "oauth_link");
    expect(linkCookie).toBeDefined();

    const callbackReq = new Request(
      "http://localhost:5173/?code=link-code&state=test-state-abc123",
      { headers: { Cookie: `oauth_state=test-state-abc123; oauth_link=${linkCookie}` } },
    );
    const res = await googleOAuthCallback(callbackReq);
    expect(res.status).toBe(200);
    const data = await res.json() as { user: { id: number; kind: string; linkedGoogle: boolean } };
    expect(data.user.id).toBe(deviceData.user.id);
    expect(data.user.kind).toBe("google");
    expect(data.user.linkedGoogle).toBe(true);
  });
});
