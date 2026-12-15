/**
 * DDL script — Citation Gaps & Content Briefs tables.
 *
 * Manual CREATE TABLE after introspection; InnoDB/utf8mb4 conventions.
 * Run: npx tsx scripts/ddl-citation-gaps.ts
 */

import { getDb } from "../api/queries/connection";

async function main() {
  const db = getDb();

  // citation_gap_checks
  await db.execute(`
    CREATE TABLE IF NOT EXISTS citation_gap_checks (
      id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
      tenantId bigint unsigned NOT NULL,
      promptId bigint unsigned NOT NULL,
      keyword varchar(512) NOT NULL,
      status ENUM('cited','mentioned','absent','no_aio') NOT NULL,
      citedDomains json NOT NULL,
      aioText text,
      cost float,
      dataSource ENUM('live','cache') NOT NULL,
      checkedAt timestamp NOT NULL,
      createdAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX citation_gap_checks_tenant_idx (tenantId),
      INDEX citation_gap_checks_prompt_idx (promptId),
      CONSTRAINT fk_cgc_tenant FOREIGN KEY (tenantId) REFERENCES tenants(id) ON DELETE CASCADE,
      CONSTRAINT fk_cgc_prompt FOREIGN KEY (promptId) REFERENCES prompts(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // content_briefs
  await db.execute(`
    CREATE TABLE IF NOT EXISTS content_briefs (
      id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
      tenantId bigint unsigned NOT NULL,
      gapCheckId bigint unsigned NOT NULL,
      competitorDomain varchar(255) NOT NULL,
      keyword varchar(512) NOT NULL,
      markdown text NOT NULL,
      status ENUM('generated','saved_to_plan') NOT NULL DEFAULT 'generated',
      createdAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX content_briefs_tenant_idx (tenantId),
      INDEX content_briefs_gap_check_idx (gapCheckId),
      CONSTRAINT fk_cb_tenant FOREIGN KEY (tenantId) REFERENCES tenants(id) ON DELETE CASCADE,
      CONSTRAINT fk_cb_gap FOREIGN KEY (gapCheckId) REFERENCES citation_gap_checks(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  console.log("Tables created successfully.");

  // Verify
  const [gapCols] = await db.execute("SHOW COLUMNS FROM citation_gap_checks");
  const [briefCols] = await db.execute("SHOW COLUMNS FROM content_briefs");
  console.log("\ncitation_gap_checks columns:");
  console.table(gapCols);
  console.log("\ncontent_briefs columns:");
  console.table(briefCols);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
