import { reconcileGoogleUsers } from "../handlers/auth";

// One-off repair for accounts corrupted before the Google callback fix:
// merges duplicate Google rows (lossy legacy ID + exact device row) into a
// single canonical account and heals google_oauth_id to the exact value.
// Safe to re-run; logins also self-heal after deploy.
//
// Usage:
//   bun run scripts/reconcileGoogleUsers.ts           # apply
//   bun run scripts/reconcileGoogleUsers.ts --dry-run # report only
const dryRun = process.argv.includes("--dry-run");

const results = await reconcileGoogleUsers({ dryRun });

if (results.length === 0) {
  console.log(dryRun ? "dry-run: no duplicate Google accounts found" : "no duplicate Google accounts found");
} else {
  const mode = dryRun ? "dry-run" : "reconciled";
  console.log(`${mode}: ${results.length} cluster(s)`);
  for (const r of results) {
    console.log(
      `  canonical id=${r.canonicalId} username=${r.canonicalUsername} googleOauthId=${r.googleOauthId} merged=[${r.mergedIds.join(", ")}]`,
    );
  }
}
