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

import { bootstrapDevice, getRedirectUrl, googleOAuthCallback, reconcileGoogleUsers } from "../handlers/auth";
import { extractCookie } from "./testAuth";
import { parseCookies } from "../utils/cookies";
import { db } from "../db";
import { resourcesTable, usersTable } from "../db/schema";
import { eq } from "drizzle-orm";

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

describe("Google attach renames a generated device username", () => {
  const suffix = Math.random().toString(36).substring(7);
  const GOOGLE_NAME = `Rename Tester ${suffix}`;
  const GOOGLE_ID = `1${Math.floor(Math.random() * 1e20).toString().padStart(20, "0")}`;
  let restoreFetch: typeof globalThis.fetch;

  beforeAll(() => {
    restoreFetch = globalThis.fetch;
    globalThis.fetch = mock(async (url: string | URL | Request) => {
      if (url.toString().includes("googleapis.com")) {
        return new Response(JSON.stringify({
          id: GOOGLE_ID,
          name: GOOGLE_NAME,
          email: `rename-${suffix}@example.com`,
        }));
      }
      return new Response("{}");
    }) as unknown as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = restoreFetch;
  });

  test("device_xxxx becomes the Google name and its resources follow", async () => {
    const boot = await bootstrapDevice(new Request("http://localhost:3000/api/auth/device", {
      method: "POST",
      headers: { "User-Agent": "rename-device" },
    }));
    const deviceData = await boot.clone().json() as { user: { id: number; username: string } };
    expect(deviceData.user.username).toMatch(/^device_[0-9a-f]{8}$/);

    const title = `pre-link resource ${suffix}`;
    await db.insert(resourcesTable).values({
      owner: deviceData.user.username,
      title,
      resourceUrl: "https://example.com/pre-link",
    });

    const deviceCookie = extractCookie(boot, "linking_device");
    const redirectRes = await getRedirectUrl(new Request("http://localhost:3000/api/auth/google/login", {
      headers: { Cookie: `linking_device=${deviceCookie}` },
    }));
    const linkCookie = extractCookie(redirectRes, "oauth_link");
    expect(linkCookie).toBeDefined();

    const res = await googleOAuthCallback(new Request(
      "http://localhost:5173/?code=rename-code&state=test-state-abc123",
      { headers: { Cookie: `oauth_state=test-state-abc123; oauth_link=${linkCookie}` } },
    ));
    expect(res.status).toBe(200);
    const data = await res.json() as { user: { id: number; username: string; kind: string } };
    expect(data.user.id).toBe(deviceData.user.id);
    expect(data.user.username).toBe(GOOGLE_NAME);
    expect(data.user.kind).toBe("google");

    const [resource] = await db.select().from(resourcesTable).where(eq(resourcesTable.title, title));
    expect(resource.owner).toBe(GOOGLE_NAME);
  });
});

describe("Google callback finds a legacy lossy-ID account and merges into it", () => {
  const suffix = Math.random().toString(36).substring(7);
  const LEGACY_NAME = `Legacy Tester ${suffix}`;
  const GOOGLE_ID = `1${Math.floor(Math.random() * 1e20).toString().padStart(20, "0")}`;
  // What the pre-text column + migration CAST left behind: 15 significant digits, exponential form.
  const LOSSY_ID = Number(GOOGLE_ID).toPrecision(15);
  let restoreFetch: typeof globalThis.fetch;

  beforeAll(() => {
    restoreFetch = globalThis.fetch;
    globalThis.fetch = mock(async (url: string | URL | Request) => {
      if (url.toString().includes("googleapis.com")) {
        return new Response(JSON.stringify({ id: GOOGLE_ID, name: LEGACY_NAME }));
      }
      return new Response("{}");
    }) as unknown as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = restoreFetch;
  });

  test("lossy stored ID numeric-matches, heals, and device resources merge into the real account", async () => {
    expect(LOSSY_ID).not.toBe(GOOGLE_ID);
    const [legacy] = await db.insert(usersTable).values({
      username: LEGACY_NAME,
      kind: "google",
      password: null,
      googleOauthId: LOSSY_ID,
      email: null,
    }).returning();
    const legacyTitle = `legacy resource ${suffix}`;
    await db.insert(resourcesTable).values({
      owner: LEGACY_NAME,
      title: legacyTitle,
      resourceUrl: "https://example.com/legacy",
    });

    const boot = await bootstrapDevice(new Request("http://localhost:3000/api/auth/device", {
      method: "POST",
      headers: { "User-Agent": "legacy-merge-device" },
    }));
    const deviceData = await boot.clone().json() as { user: { id: number; username: string } };
    const deviceTitle = `device resource ${suffix}`;
    await db.insert(resourcesTable).values({
      owner: deviceData.user.username,
      title: deviceTitle,
      resourceUrl: "https://example.com/device",
    });

    const deviceCookie = extractCookie(boot, "linking_device");
    const redirectRes = await getRedirectUrl(new Request("http://localhost:3000/api/auth/google/login", {
      headers: { Cookie: `linking_device=${deviceCookie}` },
    }));
    const linkCookie = extractCookie(redirectRes, "oauth_link");

    const res = await googleOAuthCallback(new Request(
      "http://localhost:5173/?code=legacy-code&state=test-state-abc123",
      { headers: { Cookie: `oauth_state=test-state-abc123; oauth_link=${linkCookie}` } },
    ));
    expect(res.status).toBe(200);
    const data = await res.json() as { user: { id: number; username: string } };
    expect(data.user.id).toBe(legacy!.id);
    expect(data.user.username).toBe(LEGACY_NAME);

    const [legacyResource] = await db.select().from(resourcesTable).where(eq(resourcesTable.title, legacyTitle));
    expect(legacyResource.owner).toBe(LEGACY_NAME);
    const [deviceResource] = await db.select().from(resourcesTable).where(eq(resourcesTable.title, deviceTitle));
    expect(deviceResource.owner).toBe(LEGACY_NAME);

    const [healed] = await db.select().from(usersTable).where(eq(usersTable.id, legacy!.id));
    expect(healed.googleOauthId).toBe(GOOGLE_ID);

    const orphan = await db.select().from(usersTable).where(eq(usersTable.username, deviceData.user.username));
    expect(orphan.length).toBe(0);
  });
});

describe("Google callback heals corrupted exact-id device row + lossy legacy row", () => {
  const suffix = Math.random().toString(36).substring(7);
  const LEGACY_NAME = `Corrupted Legacy ${suffix}`;
  const GOOGLE_ID = `1${Math.floor(Math.random() * 1e20).toString().padStart(20, "0")}`;
  const LOSSY_ID = Number(GOOGLE_ID).toPrecision(15);
  let restoreFetch: typeof globalThis.fetch;

  beforeAll(() => {
    restoreFetch = globalThis.fetch;
    globalThis.fetch = mock(async (url: string | URL | Request) => {
      if (url.toString().includes("googleapis.com")) {
        return new Response(JSON.stringify({ id: GOOGLE_ID, name: LEGACY_NAME, email: `corrupted-${suffix}@example.com` }));
      }
      return new Response("{}");
    }) as unknown as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = restoreFetch;
  });

  test("login collapses the duplicate and keeps the real account's resources", async () => {
    expect(LOSSY_ID).not.toBe(GOOGLE_ID);

    // Real legacy account: lossy stored Google ID, real username/resources.
    const [legacy] = await db.insert(usersTable).values({
      username: LEGACY_NAME,
      kind: "google",
      password: null,
      googleOauthId: LOSSY_ID,
      email: `corrupted-${suffix}@example.com`,
    }).returning();
    const legacyTitle = `legacy-corrupted-${suffix}`;
    await db.insert(resourcesTable).values({
      owner: LEGACY_NAME,
      title: legacyTitle,
      resourceUrl: "https://example.com/legacy-corrupted",
    });

    // Corrupted throwaway row created by the old buggy attach: exact Google ID,
    // generated device_xxxx username, and some of its own resources.
    const corruptedName = `device_${Math.random().toString(16).slice(2, 10)}`;
    const [corrupted] = await db.insert(usersTable).values({
      username: corruptedName,
      kind: "google",
      password: null,
      googleOauthId: GOOGLE_ID,
      email: `corrupted-${suffix}@example.com`,
    }).returning();
    const corruptedTitle = `device-corrupted-${suffix}`;
    await db.insert(resourcesTable).values({
      owner: corruptedName,
      title: corruptedTitle,
      resourceUrl: "https://example.com/device-corrupted",
    });

    // A fresh device session logs in with Google (no link cookie).
    const res = await googleOAuthCallback(new Request(
      "http://localhost:5173/?code=corrupt-code&state=test-state-abc123",
      { headers: { Cookie: "oauth_state=test-state-abc123" } },
    ));
    expect(res.status).toBe(200);
    const data = await res.json() as { user: { id: number; username: string; kind: string } };

    // Canonical account is the real legacy one (not the device row).
    expect(data.user.id).toBe(legacy!.id);
    expect(data.user.username).toBe(LEGACY_NAME);
    expect(data.user.kind).toBe("google");

    const [legacyResource] = await db.select().from(resourcesTable).where(eq(resourcesTable.title, legacyTitle));
    expect(legacyResource.owner).toBe(LEGACY_NAME);
    const [deviceResource] = await db.select().from(resourcesTable).where(eq(resourcesTable.title, corruptedTitle));
    expect(deviceResource.owner).toBe(LEGACY_NAME);

    const [healed] = await db.select().from(usersTable).where(eq(usersTable.id, legacy!.id));
    expect(healed.googleOauthId).toBe(GOOGLE_ID);

    const orphan = await db.select().from(usersTable).where(eq(usersTable.id, corrupted!.id));
    expect(orphan.length).toBe(0);
  });
});

describe("reconcileGoogleUsers repairs corrupted duplicate rows", () => {
  test("merges lossy+exact duplicate cluster and heals the exact ID (dry-run reports only)", async () => {
    const suffix = Math.random().toString(36).substring(7);
    const realName = `Recon Legacy ${suffix}`;
    const googleId = `1${Math.floor(Math.random() * 1e20).toString().padStart(20, "0")}`;
    const lossyId = Number(googleId).toPrecision(15);
    expect(lossyId).not.toBe(googleId);

    const [legacy] = await db.insert(usersTable).values({
      username: realName,
      kind: "google",
      password: null,
      googleOauthId: lossyId,
      email: `recon-${suffix}@example.com`,
    }).returning();
    const legacyTitle = `recon-legacy-${suffix}`;
    await db.insert(resourcesTable).values({ owner: realName, title: legacyTitle, resourceUrl: "https://example.com/r1" });

    const deviceName = `device_${Math.random().toString(16).slice(2, 10)}`;
    const [device] = await db.insert(usersTable).values({
      username: deviceName,
      kind: "google",
      password: null,
      googleOauthId: googleId,
      email: `recon-${suffix}@example.com`,
    }).returning();
    const deviceTitle = `recon-device-${suffix}`;
    await db.insert(resourcesTable).values({ owner: deviceName, title: deviceTitle, resourceUrl: "https://example.com/r2" });

    const dry = await reconcileGoogleUsers({ dryRun: true });
    const report = dry.find((r) => r.canonicalId === legacy!.id);
    expect(report).toBeDefined();
    expect(report!.mergedIds).toContain(device!.id);

    // dry-run made no changes
    const [legacyStill] = await db.select().from(usersTable).where(eq(usersTable.id, legacy!.id));
    expect(legacyStill.googleOauthId).toBe(lossyId);
    const [deviceStill] = await db.select().from(usersTable).where(eq(usersTable.id, device!.id));
    expect(deviceStill.username).toBe(deviceName);

    const applied = await reconcileGoogleUsers();
    const appliedReport = applied.find((r) => r.canonicalId === legacy!.id);
    expect(appliedReport).toBeDefined();
    expect(appliedReport!.googleOauthId).toBe(googleId);

    const [legacyAfter] = await db.select().from(usersTable).where(eq(usersTable.id, legacy!.id));
    expect(legacyAfter.googleOauthId).toBe(googleId);
    expect(legacyAfter.username).toBe(realName);

    const [legacyResource] = await db.select().from(resourcesTable).where(eq(resourcesTable.title, legacyTitle));
    const [deviceResource] = await db.select().from(resourcesTable).where(eq(resourcesTable.title, deviceTitle));
    expect(legacyResource.owner).toBe(realName);
    expect(deviceResource.owner).toBe(realName);

    const gone = await db.select().from(usersTable).where(eq(usersTable.id, device!.id));
    expect(gone.length).toBe(0);

    // idempotent
    const second = await reconcileGoogleUsers();
    expect(second.find((r) => r.canonicalId === legacy!.id)).toBeUndefined();
  });
});
