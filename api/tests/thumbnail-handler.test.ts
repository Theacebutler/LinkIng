// Integration tests for the thumbnail-caching branch (feat/thumbnail-caching):
//   - GET /api/resources/screenshots/:id/image  (signed URLs, HTTP caching)
//   - imageUrl attached by GET/POST /api/resources
//   - payload / response-time improvement vs. the old full-size PNG pipeline
//
// Uses a throwaway SQLite DB (DB_CONN is pointed at a temp file BEFORE the
// handlers/db modules are imported), so the dev database is never touched
// when this file runs standalone. Rows are also deleted in afterAll in case
// a full-suite run shares a module registry with other test files.

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { resourcesTable, screenshotsTable, usersTable } from "../db/schema";

// Must be set before config.ts (loaded transitively by the handlers) reads
// DB_CONN. Static imports above do not pull in config; handlers are imported
// dynamically in beforeAll.
const tmpDbDir = mkdtempSync(join(tmpdir(), "thumbnail-test-"));
process.env.DB_CONN = join(tmpDbDir, "test.db");

type HandlerModule = typeof import("../handlers/api_resources_screenshots");
type ResourcesModule = typeof import("../handlers/api_resources");
type ThumbUrlModule = typeof import("../utils/thumbnailUrl");
type ResizeModule = typeof import("../utils/resizeThumbnail");
type DbModule = typeof import("../db");

let getImage: HandlerModule["apiResourceScreenshotGetImage"];
let apiResourcesGet: ResourcesModule["apiResourcesGet"];
let apiResourcesPost: ResourcesModule["apiResourcesPost"];
let signThumbnailUrl: ThumbUrlModule["signThumbnailUrl"];
let verifyThumbnailSignature: ThumbUrlModule["verifyThumbnailSignature"];
let THUMBNAIL_EXP_WINDOW_SECONDS: ThumbUrlModule["THUMBNAIL_EXP_WINDOW_SECONDS"];
let toWebpThumbnail: ResizeModule["toWebpThumbnail"];
let db: DbModule["db"];

const owner = `thumb-test-${Date.now()}`;
const createdResourceIds: number[] = [];
const queuedScreenshots: { url?: string; resourceId?: number }[] = [];

async function makeResource(title = "thumb test resource"): Promise<number> {
  const [row] = await db
    .insert(resourcesTable)
    .values({ owner, title, resourceUrl: "https://example.com", tags: [] })
    .returning();
  createdResourceIds.push(row.id);
  return row.id;
}

async function makeScreenshot(
  resourceId: number,
  image: string | null,
  contentType: string | null = "image/webp",
): Promise<void> {
  await db.insert(screenshotsTable).values({
    resourceId,
    image,
    contentType,
    width: 600,
    height: 240,
    methodUsed: "openGraph",
  });
}

/** Minimal stand-in for Bun.BunRequest: handler only uses params/url/headers. */
function imageReq(id: number, url: string, headers: Record<string, string> = {}): any {
  const req: any = new Request(url, { headers });
  req.params = { id: String(id) };
  return req;
}

function signedUrl(id: number, nowSec?: number): string {
  return `http://localhost${signThumbnailUrl(id, nowSec)}`;
}

beforeAll(async () => {
  // The screenshot queue would launch a real browser; stub it and record calls.
  mock.module("../utils/screenshot", () => ({
    default: (url?: string, resourceId?: number) => {
      queuedScreenshots.push({ url, resourceId });
    },
  }));

  const screenshots = (await import("../handlers/api_resources_screenshots")) as HandlerModule;
  getImage = screenshots.apiResourceScreenshotGetImage;
  const resources = (await import("../handlers/api_resources")) as ResourcesModule;
  apiResourcesGet = resources.apiResourcesGet;
  apiResourcesPost = resources.apiResourcesPost;
  const url = (await import("../utils/thumbnailUrl")) as ThumbUrlModule;
  signThumbnailUrl = url.signThumbnailUrl;
  verifyThumbnailSignature = url.verifyThumbnailSignature;
  THUMBNAIL_EXP_WINDOW_SECONDS = url.THUMBNAIL_EXP_WINDOW_SECONDS;
  const resize = (await import("../utils/resizeThumbnail")) as ResizeModule;
  toWebpThumbnail = resize.toWebpThumbnail;
  db = (await import("../db")).db;

  await db.insert(usersTable).values({ username: owner, password: "test-password" });
});

afterAll(async () => {
  for (const id of createdResourceIds) {
    await db.delete(screenshotsTable).where(eq(screenshotsTable.resourceId, id));
    await db.delete(resourcesTable).where(eq(resourcesTable.id, id));
  }
  await db.delete(usersTable).where(eq(usersTable.username, owner));
  rmSync(tmpDbDir, { recursive: true, force: true });
});

describe("GET screenshot image: signed URL gate", () => {
  test("403 + no-store when the signature is missing", async () => {
    const id = await makeResource();
    await makeScreenshot(id, Buffer.from("fake").toString("base64"));

    const res = await getImage(imageReq(id, `http://localhost/api/resources/screenshots/${id}/image`));
    expect(res.status).toBe(403);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "Forbidden" });
  });

  test("403 when the signature is tampered with", async () => {
    const id = await makeResource();
    await makeScreenshot(id, Buffer.from("fake").toString("base64"));

    const url = signedUrl(id).replace(/sig=./, (m) => (m.endsWith("a") ? "sig=b" : "sig=a"));
    const res = await getImage(imageReq(id, url));
    expect(res.status).toBe(403);
  });

  test("403 when a URL signed for another resource is replayed", async () => {
    const id = await makeResource();
    const otherId = await makeResource();
    await makeScreenshot(id, Buffer.from("fake").toString("base64"));

    const res = await getImage(imageReq(id, signedUrl(otherId)));
    expect(res.status).toBe(403);
  });

  test("403 when the signature is two expiry buckets old", async () => {
    const id = await makeResource();
    await makeScreenshot(id, Buffer.from("fake").toString("base64"));

    const old = Math.floor(Date.now() / 1000) - 2 * THUMBNAIL_EXP_WINDOW_SECONDS - 100;
    const res = await getImage(imageReq(id, signedUrl(id, old)));
    expect(res.status).toBe(403);
  });
});

describe("GET screenshot image: serving + HTTP caching", () => {
  test("200 serves the stored WebP bytes with immutable caching and a content-hash ETag", async () => {
    const png = await sharp({
      create: { width: 1820, height: 720, channels: 3, background: "#804020" },
    }).png().toBuffer();
    const thumb = await toWebpThumbnail(png);
    const id = await makeResource();
    await makeScreenshot(id, thumb.image, thumb.contentType);

    const res = await getImage(imageReq(id, signedUrl(id)));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{64}"$/);
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(thumb.image, "base64"))).toBe(true);
  });

  test("200 sniffs the real content type for legacy rows instead of always claiming PNG", async () => {
    const png = await sharp({
      create: { width: 32, height: 16, channels: 3, background: "#000" },
    }).png().toBuffer();
    const jpeg = await sharp({
      create: { width: 32, height: 16, channels: 3, background: "#000" },
    }).jpeg().toBuffer();

    const pngId = await makeResource();
    await makeScreenshot(pngId, png.toString("base64"), null);
    const pngRes = await getImage(imageReq(pngId, signedUrl(pngId)));
    expect(pngRes.headers.get("Content-Type")).toBe("image/png");

    const jpegId = await makeResource();
    await makeScreenshot(jpegId, jpeg.toString("base64"), null);
    const jpegRes = await getImage(imageReq(jpegId, signedUrl(jpegId)));
    expect(jpegRes.headers.get("Content-Type")).toBe("image/jpeg");
    await jpegRes.arrayBuffer();
  });

  test("304 with an empty body when If-None-Match matches (weak and list forms included)", async () => {
    const png = await sharp({
      create: { width: 64, height: 32, channels: 3, background: "#123456" },
    }).png().toBuffer();
    const id = await makeResource();
    await makeScreenshot(id, png.toString("base64"), "image/png");

    const first = await getImage(imageReq(id, signedUrl(id)));
    const etag = first.headers.get("ETag");
    await first.arrayBuffer();
    expect(etag).toBeString();

    for (const inm of [etag as string, `W/${etag}`, `"nope", ${etag}`]) {
      const res = await getImage(imageReq(id, signedUrl(id), { "If-None-Match": inm }));
      expect(res.status).toBe(304);
      expect(res.headers.get("ETag")).toBe(etag);
      expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
      expect(await res.text()).toBe("");
    }
  });

  test("200 with the new image when the ETag no longer matches (regenerated screenshot)", async () => {
    const v1 = await sharp({
      create: { width: 64, height: 32, channels: 3, background: "#111111" },
    }).png().toBuffer();
    const v2 = await sharp({
      create: { width: 64, height: 32, channels: 3, background: "#eeeeee" },
    }).png().toBuffer();
    const id = await makeResource();
    await makeScreenshot(id, v1.toString("base64"), "image/png");

    const first = await getImage(imageReq(id, signedUrl(id)));
    const oldEtag = first.headers.get("ETag");
    await first.arrayBuffer();

    await db.update(screenshotsTable)
      .set({ image: v2.toString("base64") })
      .where(eq(screenshotsTable.resourceId, id));

    const res = await getImage(imageReq(id, signedUrl(id), { "If-None-Match": oldEtag as string }));
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).not.toBe(oldEtag);
    expect(Buffer.from(await res.arrayBuffer()).equals(v2)).toBe(true);
  });

  test("404 + no-store when no screenshot exists yet (never cache 'not generated yet')", async () => {
    const id = await makeResource();

    const res = await getImage(imageReq(id, signedUrl(id)));
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  test("404 + no-store when the screenshot row has no image yet", async () => {
    const id = await makeResource();
    await makeScreenshot(id, null);

    const res = await getImage(imageReq(id, signedUrl(id)));
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("resource responses carry a signed imageUrl only when a preview exists", () => {
  test("GET attaches a stable, verifiable imageUrl for resources with an image, null otherwise", async () => {
    const withImage = await makeResource("has preview");
    await makeScreenshot(withImage, Buffer.from("fake-webp").toString("base64"));
    const withoutImage = await makeResource("no screenshot row");
    const emptyImage = await makeResource("empty screenshot row");
    await makeScreenshot(emptyImage, null);

    const call = async () =>
      (await (await apiResourcesGet({ user: { sub: owner } } as any)).json()) as any[];

    const first = await call();
    const byId = (id: number) => first.find((r: any) => r.id === id);

    expect(byId(withoutImage).imageUrl).toBeNull();
    expect(byId(emptyImage).imageUrl).toBeNull();

    const url = new URL(byId(withImage).imageUrl, "http://localhost");
    expect(url.pathname).toBe(`/api/resources/screenshots/${withImage}/image`);
    expect(
      verifyThumbnailSignature(
        withImage,
        Number(url.searchParams.get("exp")),
        url.searchParams.get("sig"),
      ),
    ).toBe(true);

    // Same URL on refetch (30-day bucket) so browsers reuse the HTTP cache
    // entry instead of re-downloading the image on every page load.
    const second = await call();
    expect(second.find((r: any) => r.id === withImage).imageUrl).toBe(byId(withImage).imageUrl);
  });

  test("POST stores a resized WebP and returns its signed imageUrl immediately", async () => {
    const png = await sharp({
      create: { width: 1820, height: 720, channels: 3, background: "#336699" },
    }).png().toBuffer();
    const html =
      `<html><head><title>ignored</title>` +
      `<meta property="og:title" content="OG title">` +
      `<meta property="og:image" content="https://img.example/og.png"></head></html>`;

    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: any) => {
      const url = String(input?.url ?? input);
      if (url.includes("og.png")) return Promise.resolve(new Response(png));
      return Promise.resolve(new Response(html, { headers: { "Content-Type": "text/html" } }));
    }) as any;

    try {
      const req: any = new Request("http://localhost/api/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resourceUrl: "https://example.com/post", title: "", tags: [] }),
      });
      req.user = { sub: owner };

      const res = await apiResourcesPost(req);
      expect(res.status).toBe(200);
      const out = await res.json() as any;
      createdResourceIds.push(out.id);

      expect(out.imageUrl).toBeString();
      const u = new URL(out.imageUrl, "http://localhost");
      expect(
        verifyThumbnailSignature(out.id, Number(u.searchParams.get("exp")), u.searchParams.get("sig")),
      ).toBe(true);

      const [shot] = await db.select().from(screenshotsTable)
        .where(eq(screenshotsTable.resourceId, out.id));
      expect(shot.contentType).toBe("image/webp");
      expect(shot.width).toBe(600);
      const stored = Buffer.from(shot.image as string, "base64");
      expect(stored.toString("ascii", 0, 4)).toBe("RIFF");
      expect(stored.length).toBeLessThan(png.length);

      // Round-trip: the URL from the POST response actually serves the image.
      const img = await getImage(imageReq(out.id, `http://localhost${out.imageUrl}`));
      expect(img.status).toBe(200);
      expect(img.headers.get("Content-Type")).toBe("image/webp");
      await img.arrayBuffer();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("POST without an OG image returns imageUrl: null and queues a screenshot", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() =>
      Promise.resolve(new Response("<html><head></head></html>", {
        headers: { "Content-Type": "text/html" },
      }))) as any;

    try {
      const before = queuedScreenshots.length;
      const req: any = new Request("http://localhost/api/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resourceUrl: "https://example.com/no-og", title: "no og", tags: [] }),
      });
      req.user = { sub: owner };

      const out = await (await apiResourcesPost(req)).json() as any;
      createdResourceIds.push(out.id);
      expect(out.imageUrl).toBeNull();
      expect(queuedScreenshots.length).toBe(before + 1);
      expect(queuedScreenshots.at(-1)).toEqual({
        url: "https://example.com/no-og",
        resourceId: out.id,
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("thumbnail payload + response time vs. the old pipeline", () => {
  // Deterministic photo-like noise (seeded LCG) at the old screenshot size.
  function noisePng(width: number, height: number): Promise<Buffer> {
    let s = 42;
    const raw = Buffer.alloc(width * height * 3);
    for (let i = 0; i < raw.length; i++) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      raw[i] = s & 0xff;
    }
    return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
  }

  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

  test("600px WebP is a fraction of the old full-size PNG / base64 payload", async () => {
    const png = await noisePng(1820, 720);
    const thumb = await toWebpThumbnail(png);
    const webpBytes = Buffer.from(thumb.image, "base64").length;

    // Old path: raw PNG over the wire, then a +33% base64 data-URI in JS/localStorage.
    const oldBase64Bytes = png.toString("base64").length;

    console.info(
      `[perf] old PNG=${png.length}B base64=${oldBase64Bytes}B | new WebP=${webpBytes}B ` +
      `(${thumb.width}x${thumb.height}, ${(webpBytes / png.length * 100).toFixed(1)}% of PNG, ` +
      `${(webpBytes / oldBase64Bytes * 100).toFixed(1)}% of base64)`,
    );

    expect(thumb.width).toBe(600);
    expect(webpBytes).toBeLessThan(png.length * 0.35);
    expect(webpBytes).toBeLessThan(oldBase64Bytes * 0.25);
  });

  test("revalidation is a bodyless 304 and full serves stay fast", async () => {
    const png = await noisePng(1820, 720);
    const thumb = await toWebpThumbnail(png);
    const webpBytes = Buffer.from(thumb.image, "base64");
    const id = await makeResource("perf");
    await makeScreenshot(id, thumb.image, thumb.contentType);

    const timedGet = async (headers: Record<string, string> = {}) => {
      const start = performance.now();
      const res = await getImage(imageReq(id, signedUrl(id), headers));
      const body = Buffer.from(await res.arrayBuffer());
      return { status: res.status, etag: res.headers.get("ETag") as string, bodyBytes: body.length, ms: performance.now() - start };
    };

    await timedGet(); // warm up JIT / DB page cache
    const full = await timedGet();
    expect(full.status).toBe(200);
    expect(full.bodyBytes).toBe(webpBytes.length);

    const fullTimes: number[] = [];
    const notModifiedTimes: number[] = [];
    for (let i = 0; i < 30; i++) {
      fullTimes.push((await timedGet()).ms);
      const nm = await timedGet({ "If-None-Match": full.etag });
      expect(nm.status).toBe(304);
      expect(nm.bodyBytes).toBe(0);
      notModifiedTimes.push(nm.ms);
    }

    console.info(
      `[perf] handler median: 200=${median(fullTimes).toFixed(2)}ms (${full.bodyBytes}B) | ` +
      `304=${median(notModifiedTimes).toFixed(2)}ms (0B) | ` +
      `repeat views within max-age=31536000 + stable bucketed URL: 0 requests`,
    );

    // Generous bounds: these guard against pathological regressions, while
    // the byte counts above (deterministic) are the actual perf proof.
    expect(median(fullTimes)).toBeLessThan(50);
    expect(median(notModifiedTimes)).toBeLessThan(50);
  }, 30_000);
});
