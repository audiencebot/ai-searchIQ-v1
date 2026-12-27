/**
 * Dev-only: run a REAL Initial Audit assembly for the Northwind demo tenant
 * against the live DB and print a section summary. READ-ONLY w.r.t. reports —
 * no emails, no report rows, no status changes. Gap checks may be persisted
 * (same as a portal gap-check run) and may spend up to $0.10 on DataForSEO.
 *
 * Run: npx tsx scripts/dev-audit-northwind.ts
 */
import "dotenv/config";
import { like } from "drizzle-orm";
import { tenants } from "../db/schema";
import { getDb } from "../api/queries/connection";
import { assembleInitialAudit } from "../api/services/audit-report";

const row = await getDb().query.tenants.findFirst({
  where: like(tenants.name, "%orthwind%"),
});
if (!row) {
  console.error("No Northwind tenant found.");
  process.exit(1);
}
console.log(`Tenant: #${row.id} ${row.name} (${row.websiteUrl})`);
console.log("Assembling (live DB + live checks, cap $0.10)…");

const audit = await assembleInitialAudit(row.id);

console.log("\n=== Initial Audit — section summary ===");
console.log(`header:        ${audit.header.businessName} · ${audit.header.domain} · ${audit.header.categoryLabel} · score ${audit.header.headlineScore ?? "null"}`);
console.log(`execSummary:   ${audit.executiveSummary.slice(0, 140)}…`);
console.log(`aiVisibility:  ${audit.aiVisibility.state} (${audit.aiVisibility.keywordsSource ?? "none"}) score=${audit.aiVisibility.score ?? "null"} rows=${audit.aiVisibility.rows.length} ${JSON.stringify(audit.aiVisibility.summary)}`);
console.log(`competitors:   ${audit.competitorLeaderboard.state} rows=${audit.competitorLeaderboard.rows.length} googleKept=${audit.competitorLeaderboard.googleKeptCitations} top=${audit.competitorLeaderboard.rows[0]?.domain ?? "-"}`);
console.log(`briefs:        ${audit.contentBriefs.state} items=${audit.contentBriefs.items.length}`);
const fp = audit.firstParty;
console.log(`firstParty:    gsc=${fp.gsc.connected}${fp.gsc.data ? "+data" : ""} ga4=${fp.ga4.connected}${fp.ga4.data ? "+data" : ""} gbp=${fp.gbp.connected}${fp.gbp.data ? "+data" : ""} aiSurfaces=${fp.gscAiSurfaces.connected}${fp.gscAiSurfaces.data ? "+data" : ""}`);
console.log(`readiness:     ${audit.readiness.state} robots=${audit.readiness.readiness?.robotsTxt.status} schema=${audit.readiness.readiness?.structuredData.status} llms=${audit.readiness.readiness?.llmsTxt.status}`);
console.log(`llmsTxt:       status=${audit.llmsTxt.currentStatus} content=${audit.llmsTxt.content ? `${audit.llmsTxt.content.length} chars` : "null"}`);
console.log(`actionPlan:    ${audit.actionPlan.length} items — ${audit.actionPlan.map((a) => `[${a.priority}] ${a.title}`).join(" | ")}`);
console.log(`meta:          cost=$${audit.meta.auditCost} sections=${audit.meta.sectionsWithData}/${audit.meta.sectionsTotal}`);
process.exit(0);
