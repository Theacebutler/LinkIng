import { eq, isNotNull } from "drizzle-orm";
import { db } from "../db";
import { screenshotsTable } from "../db/schema";
import { toWebpThumbnail } from "../utils/resizeThumbnail";

// One-time migration: re-encode stored thumbnails as 600px WebP and
// populate content_type. Rows already stored as WebP are skipped, so
// re-running this script is a no-op for migrated rows.
const rows = await db.select()
  .from(screenshotsTable)
  .where(isNotNull(screenshotsTable.image));

let updated = 0;
let skipped = 0;
let failed = 0;

for (const row of rows) {
  if (row.contentType === "image/webp") {
    skipped++;
    continue;
  }
  try {
    const thumb = await toWebpThumbnail(Buffer.from(row.image as string, "base64"));
    await db.update(screenshotsTable)
      .set({
        image: thumb.image,
        contentType: thumb.contentType,
        width: thumb.width || row.width,
        height: thumb.height || row.height,
      })
      .where(eq(screenshotsTable.id, row.id));
    updated++;
  } catch (e) {
    failed++;
    console.error(`backfill failed for screenshot ${row.id}:`, e);
  }
}

console.log(`backfill done: ${updated} updated, ${skipped} skipped, ${failed} failed, ${rows.length} total`);
