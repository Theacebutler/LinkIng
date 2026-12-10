import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config";

// Thumbnail URLs are signed with an expiry bucketed to 30-day windows.
// Bucketing keeps the URL identical for every list fetch within a window,
// so browsers hit the HTTP cache instead of busting it with a fresh URL
// on each page load.
export const THUMBNAIL_EXP_WINDOW_SECONDS = 30 * 24 * 60 * 60;

/** End of the expiry bucket containing `nowSec` (bucket boundaries every 30 days). */
export function thumbnailBucketEnd(nowSec: number): number {
  return (Math.floor(nowSec / THUMBNAIL_EXP_WINDOW_SECONDS) + 1) * THUMBNAIL_EXP_WINDOW_SECONDS;
}

function sign(resourceId: number, exp: number): string {
  return createHmac("sha256", config.THUMBNAIL_HMAC_SECRET as string)
    .update(`${resourceId}.${exp}`)
    .digest("hex");
}

/** Relative signed URL the frontend can use directly as an <img src>. */
export function signThumbnailUrl(resourceId: number, nowSec = Math.floor(Date.now() / 1000)): string {
  const exp = thumbnailBucketEnd(nowSec);
  return `/api/resources/screenshots/${resourceId}/image?exp=${exp}&sig=${sign(resourceId, exp)}`;
}

/**
 * Verify a signed thumbnail URL. Accepts the current bucket and the
 * previous one (grace period) so pages loaded before a bucket rollover
 * keep working until they refetch the resource list.
 */
export function verifyThumbnailSignature(
  resourceId: number,
  exp: number,
  sig: string | null,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!sig || !Number.isInteger(exp) || exp <= 0) return false;
  const currentEnd = thumbnailBucketEnd(nowSec);
  const previousEnd = currentEnd - THUMBNAIL_EXP_WINDOW_SECONDS;
  if (exp !== currentEnd && exp !== previousEnd) return false;
  const expected = sign(resourceId, exp);
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}
