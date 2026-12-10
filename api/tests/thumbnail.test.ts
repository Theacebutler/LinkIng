import { describe, expect, test } from "bun:test";
import sharp from "sharp";
import {
  THUMBNAIL_EXP_WINDOW_SECONDS,
  signThumbnailUrl,
  thumbnailBucketEnd,
  verifyThumbnailSignature,
} from "../utils/thumbnailUrl";
import { sniffContentType, toWebpThumbnail } from "../utils/resizeThumbnail";

const W = THUMBNAIL_EXP_WINDOW_SECONDS;
// An exact bucket boundary: bucket 20 spans [20W, 21W)
const BOUNDARY = 20 * W;

function parseSignedUrl(url: string) {
  const u = new URL(url, "http://localhost");
  return {
    id: Number(u.pathname.split("/").at(-2)),
    exp: Number(u.searchParams.get("exp")),
    sig: u.searchParams.get("sig"),
  };
}

describe("thumbnail signing", () => {
  test("round-trips: a freshly signed URL verifies", () => {
    const { id, exp, sig } = parseSignedUrl(signThumbnailUrl(42, BOUNDARY + 100));
    expect(id).toBe(42);
    expect(verifyThumbnailSignature(id, exp, sig, BOUNDARY + 100)).toBe(true);
  });

  test("URL is identical for every signing within the same bucket", () => {
    const a = signThumbnailUrl(42, BOUNDARY + 1);
    const b = signThumbnailUrl(42, BOUNDARY + W - 1);
    expect(a).toBe(b);
  });

  test("different buckets produce different URLs", () => {
    const a = signThumbnailUrl(42, BOUNDARY - 1);
    const b = signThumbnailUrl(42, BOUNDARY + 1);
    expect(a).not.toBe(b);
  });

  test("bucket end is the next window boundary", () => {
    expect(thumbnailBucketEnd(BOUNDARY - 1)).toBe(BOUNDARY);
    expect(thumbnailBucketEnd(BOUNDARY)).toBe(BOUNDARY + W);
  });

  test("previous bucket is accepted within the grace period", () => {
    // Signed just before rollover, verified just after
    const { id, exp, sig } = parseSignedUrl(signThumbnailUrl(7, BOUNDARY - 1));
    expect(verifyThumbnailSignature(id, exp, sig, BOUNDARY + 100)).toBe(true);
  });

  test("two buckets old is rejected", () => {
    const { id, exp, sig } = parseSignedUrl(signThumbnailUrl(7, BOUNDARY - W - 100));
    expect(verifyThumbnailSignature(id, exp, sig, BOUNDARY + 100)).toBe(false);
  });

  test("tampered signature is rejected", () => {
    const { id, exp, sig } = parseSignedUrl(signThumbnailUrl(42, BOUNDARY + 100));
    const tampered = (sig ?? "").replace(/^./, (c) => (c === "a" ? "b" : "a"));
    expect(verifyThumbnailSignature(id, exp, tampered, BOUNDARY + 100)).toBe(false);
  });

  test("signature for one resource does not verify for another", () => {
    const { exp, sig } = parseSignedUrl(signThumbnailUrl(42, BOUNDARY + 100));
    expect(verifyThumbnailSignature(43, exp, sig, BOUNDARY + 100)).toBe(false);
  });

  test("missing or malformed inputs are rejected", () => {
    const { exp } = parseSignedUrl(signThumbnailUrl(42, BOUNDARY + 100));
    expect(verifyThumbnailSignature(42, exp, null, BOUNDARY + 100)).toBe(false);
    expect(verifyThumbnailSignature(42, exp, "", BOUNDARY + 100)).toBe(false);
    expect(verifyThumbnailSignature(42, 0, "ab".repeat(32), BOUNDARY + 100)).toBe(false);
    expect(verifyThumbnailSignature(42, Number.NaN, "ab".repeat(32), BOUNDARY + 100)).toBe(false);
  });
});

describe("sniffContentType", () => {
  test("detects png/jpeg/webp/gif magic bytes", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#000" } }).png().toBuffer();
    const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#000" } }).jpeg().toBuffer();
    const webp = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#000" } }).webp().toBuffer();
    expect(sniffContentType(png)).toBe("image/png");
    expect(sniffContentType(jpeg)).toBe("image/jpeg");
    expect(sniffContentType(webp)).toBe("image/webp");
    expect(sniffContentType(Buffer.from("GIF89a....", "ascii"))).toBe("image/gif");
  });

  test("unknown bytes fall back to octet-stream", () => {
    expect(sniffContentType(Buffer.from("not an image at all", "utf8"))).toBe("application/octet-stream");
    expect(sniffContentType(Buffer.alloc(0))).toBe("application/octet-stream");
  });
});

describe("toWebpThumbnail", () => {
  test("resizes a large PNG to 600px-wide WebP", async () => {
    const png = await sharp({ create: { width: 1820, height: 720, channels: 3, background: "#804020" } }).png().toBuffer();
    const thumb = await toWebpThumbnail(png);
    expect(thumb.contentType).toBe("image/webp");
    expect(thumb.width).toBe(600);
    expect(thumb.height).toBeGreaterThan(0);
    const bytes = Buffer.from(thumb.image, "base64");
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(bytes.toString("ascii", 8, 12)).toBe("WEBP");
    expect(bytes.length).toBeLessThan(png.length);
  });

  test("does not enlarge small images", async () => {
    const png = await sharp({ create: { width: 100, height: 50, channels: 3, background: "#123456" } }).png().toBuffer();
    const thumb = await toWebpThumbnail(png);
    expect(thumb.contentType).toBe("image/webp");
    expect(thumb.width).toBe(100);
  });

  test("falls back to original bytes when input is not an image", async () => {
    const garbage = Buffer.from("definitely not an image", "utf8");
    const thumb = await toWebpThumbnail(garbage);
    expect(thumb.contentType).toBe("application/octet-stream");
    expect(Buffer.from(thumb.image, "base64").equals(garbage)).toBe(true);
  });
});
