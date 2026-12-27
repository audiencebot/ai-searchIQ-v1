/**
 * DDL script — Free AI Visibility Snapshot lead capture table.
 *
 * `snapshot_leads` is a PUBLIC (non-tenant-scoped) lead table: one row per
 * snapshot run. Email stays NULL until the visitor passes the unlock gate.
 * ipHash = sha256 hex of the caller IP for rate limiting (no raw IPs stored).
 *
 * Manual CREATE TABLE after introspection; InnoDB/utf8mb4 conventions.
 * Run: npx tsx scripts/ddl-snapshot-leads.ts
 */

import { getDb } from "../api/queries/connection";

async function main() {
  const db = getDb();

  await db.execute(`
    CREATE TABLE IF NOT EXISTS snapshot_leads (
      id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
      email varchar(320) NULL,
      domain varchar(255) NOT NULL,
      category varchar(64) NOT NULL,
      city varchar(255) NULL,
      score int NULL,
      resultsJson json NOT NULL,
      runCost float NULL,
      ipHash varchar(64) NOT NULL,
      createdAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX snapshot_leads_email_createdAt_idx (email, createdAt),
      INDEX snapshot_leads_createdAt_idx (createdAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  console.log("Table created successfully.");

  // Verify
  const [cols] = await db.execute("SHOW COLUMNS FROM snapshot_leads");
  console.log("\nsnapshot_leads columns:");
  console.table(cols);
  const [idx] = await db.execute("SHOW INDEX FROM snapshot_leads");
  console.log("\nsnapshot_leads indexes:");
  console.table(idx);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
