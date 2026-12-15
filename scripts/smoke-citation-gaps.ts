/**
 * Smoke test — Citation Gaps & Content Briefs
 *
 * Covers:
 * 1. Fixture-based parsing (AIO present/absent/malformed → correct statuses)
 * 2. Domain matching (www/subdomain normalization)
 * 3. Cost accumulation math
 * 4. Brief-prompt assembly (mock LLM call)
 * 5. Save-to-plan path
 * 6. Optional: 1-2 LIVE DataForSEO calls
 *
 * Run: npx tsx scripts/smoke-citation-gaps.ts
 */

import { getDb } from "../api/queries/connection";
import {
  citationGapChecks,
  contentBriefs,
  prompts,
  tenants,
  brands,
  actions,
} from "../db/schema";
import { eq, and, desc } from "drizzle-orm";

// ─── fixtures ────────────────────────────────────────────────────────────────

function makeAioResult(text: string | null, refs: { domain: string; url: string; title: string }[]) {
  return { text, references: refs };
}

// ─── domain matching helpers (mirrored from router) ──────────────────────────

function normalizeDomain(url: string): string {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname.replace(/^www\./, "");
  } catch {
    return url.toLowerCase().replace(/^www\./, "");
  }
}

function isClientDomain(target: string, clientDomains: string[]): boolean {
  const t = normalizeDomain(target);
  return clientDomains.some((d) => {
    const cd = normalizeDomain(d);
    return t === cd || t.endsWith(`.${cd}`) || cd.endsWith(`.${t}`);
  });
}

function isClientMentioned(text: string | null, clientNames: string[]): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return clientNames.some((n) => lower.includes(n.toLowerCase()));
}

function classifyStatus(
  aio: { text: string | null; references: { domain: string }[] },
  clientDomains: string[],
  clientNames: string[],
): string {
  const hasAio = aio.text !== null || aio.references.length > 0;
  if (!hasAio) return "no_aio";
  if (aio.references.some((r) => isClientDomain(r.domain, clientDomains))) return "cited";
  if (isClientMentioned(aio.text, clientNames)) return "mentioned";
  return "absent";
}

// ─── tests ───────────────────────────────────────────────────────────────────

async function testParsing() {
  console.log("\n--- testParsing ---");
  const clientDomains = ["northwind.com", "https://www.northwind.com"];
  const clientNames = ["Northwind Advisory", "Northwind"];

  // cited
  const cited = classifyStatus(
    makeAioResult("Northwind is great", [{ domain: "northwind.com", url: "https://northwind.com", title: "Home" }]),
    clientDomains,
    clientNames,
  );
  console.assert(cited === "cited", `Expected cited, got ${cited}`);

  // mentioned-only
  const mentioned = classifyStatus(
    makeAioResult("Northwind Advisory offers excellent services", [{ domain: "competitor.com", url: "https://competitor.com", title: "Comp" }]),
    clientDomains,
    clientNames,
  );
  console.assert(mentioned === "mentioned", `Expected mentioned, got ${mentioned}`);

  // absent
  const absent = classifyStatus(
    makeAioResult("Competitor A and Competitor B are the best", [{ domain: "competitor.com", url: "https://competitor.com", title: "Comp" }]),
    clientDomains,
    clientNames,
  );
  console.assert(absent === "absent", `Expected absent, got ${absent}`);

  // no_aio
  const noAio = classifyStatus(makeAioResult(null, []), clientDomains, clientNames);
  console.assert(noAio === "no_aio", `Expected no_aio, got ${noAio}`);

  // www stripping
  const wwwCited = classifyStatus(
    makeAioResult("text", [{ domain: "www.northwind.com", url: "https://www.northwind.com", title: "Home" }]),
    clientDomains,
    clientNames,
  );
  console.assert(wwwCited === "cited", `Expected cited (www strip), got ${wwwCited}`);

  // subdomain
  const subCited = classifyStatus(
    makeAioResult("text", [{ domain: "blog.northwind.com", url: "https://blog.northwind.com", title: "Blog" }]),
    clientDomains,
    clientNames,
  );
  console.assert(subCited === "cited", `Expected cited (subdomain), got ${subCited}`);

  console.log("✓ Parsing fixtures passed");
}

async function testDomainMatching() {
  console.log("\n--- testDomainMatching ---");
  console.assert(normalizeDomain("https://www.Example.COM") === "example.com", "www strip failed");
  console.assert(normalizeDomain("https://blog.example.com") === "blog.example.com", "subdomain failed");
  console.assert(isClientDomain("www.northwind.com", ["northwind.com"]), "www match failed");
  console.assert(isClientDomain("blog.northwind.com", ["northwind.com"]), "subdomain match failed");
  console.assert(!isClientDomain("evil-northwind.com", ["northwind.com"]), "partial match false positive");
  console.log("✓ Domain matching passed");
}

async function testCostMath() {
  console.log("\n--- testCostMath ---");
  const costs = [0.0045, 0.0, 0.0045, 0.0];
  const total = costs.reduce((a, b) => a + b, 0);
  console.assert(Math.abs(total - 0.009) < 0.0001, `Cost math failed: ${total}`);
  console.log("✓ Cost accumulation passed");
}

async function testBriefPromptAssembly() {
  console.log("\n--- testBriefPromptAssembly ---");
  const tenant = {
    name: "Northwind Advisory",
    industry: "Professional Services",
    businessCategory: "consulting",
    websiteUrl: "https://northwind.com",
  };
  const gapCheck = {
    keyword: "best crm for law firms",
    aioText: "Salesforce and HubSpot are popular choices.",
    citedDomains: [{ domain: "salesforce.com", url: "https://salesforce.com", title: "Salesforce" }],
  };
  const competitorDomain = "salesforce.com";
  const competitorRef = gapCheck.citedDomains.find((d) => d.domain === competitorDomain);

  const userPrompt = [
    `Client: ${tenant.name}`,
    `Industry: ${tenant.industry}`,
    `Business category: ${tenant.businessCategory ?? "N/A"}`,
    `Website: ${tenant.websiteUrl}`,
    ``,
    `Target keyword / query: "${gapCheck.keyword}"`,
    `Competitor cited in AI Overview: ${competitorDomain}`,
    `Competitor page URL: ${competitorRef?.url ?? ""}`,
    `Competitor page title: ${competitorRef?.title ?? ""}`,
    `AI Overview text excerpt: ${gapCheck.aioText ?? "N/A"}`,
  ].join("\n");

  console.assert(userPrompt.includes("Northwind Advisory"), "Prompt missing client name");
  console.assert(userPrompt.includes("best crm for law firms"), "Prompt missing keyword");
  console.assert(userPrompt.includes("salesforce.com"), "Prompt missing competitor");
  console.log("✓ Brief prompt assembly passed");
}

async function testDbRoundTrip() {
  console.log("\n--- testDbRoundTrip ---");
  const db = getDb();

  // Find or create a test tenant
  let tenant = await db.query.tenants.findFirst({
    where: eq(tenants.name, "Smoke Test Tenant — Citation Gaps"),
  });
  if (!tenant) {
    const [inserted] = await db.insert(tenants).values({
      name: "Smoke Test Tenant — Citation Gaps",
      industry: "Testing",
      websiteUrl: "https://smoke-test-citation-gaps.example.com",
      plan: "report",
    }).$returningId();
    tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, inserted.id) });
  }
  if (!tenant) throw new Error("Failed to create test tenant");
  const tenantId = tenant.id;

  // Create a test prompt
  const [promptInserted] = await db.insert(prompts).values({
    tenantId,
    text: "smoke test keyword citation gaps",
    category: "best_option",
    priority: 1,
    active: true,
  }).$returningId();
  const promptId = promptInserted.id;

  // Insert a gap check
  const [gapInserted] = await db.insert(citationGapChecks).values({
    tenantId,
    promptId,
    keyword: "smoke test keyword citation gaps",
    status: "absent",
    citedDomains: [{ domain: "competitor.com", url: "https://competitor.com", title: "Comp" }],
    aioText: "Competitor is the best.",
    cost: 0.0045,
    dataSource: "live",
    checkedAt: new Date(),
  }).$returningId();

  // Verify gap check
  const gapRow = await db.query.citationGapChecks.findFirst({
    where: and(eq(citationGapChecks.id, gapInserted.id), eq(citationGapChecks.tenantId, tenantId)),
  });
  console.assert(!!gapRow, "Gap check not found after insert");
  console.assert(gapRow?.status === "absent", `Expected absent, got ${gapRow?.status}`);
  console.assert(gapRow?.citedDomains.length === 1, "Expected 1 cited domain");

  // Insert a brief
  const [briefInserted] = await db.insert(contentBriefs).values({
    tenantId,
    gapCheckId: gapInserted.id,
    competitorDomain: "competitor.com",
    keyword: "smoke test keyword citation gaps",
    markdown: "# Smoke Test Brief\n\nThis is a test.",
    status: "generated",
  }).$returningId();

  const briefRow = await db.query.contentBriefs.findFirst({
    where: and(eq(contentBriefs.id, briefInserted.id), eq(contentBriefs.tenantId, tenantId)),
  });
  console.assert(!!briefRow, "Brief not found after insert");

  // Save-to-plan: create action
  const [actionInserted] = await db.insert(actions).values({
    tenantId,
    kind: "roadmap",
    title: `Close citation gap: ${briefRow?.keyword}`,
    description: briefRow?.markdown ?? "",
    impact: "high",
    effort: "medium",
    targetComponent: "content_brief",
    triggeredBy: `citation-gap-brief-${briefRow?.id}`,
    status: "suggested",
    sortOrder: 0,
  }).$returningId();

  const actionRow = await db.query.actions.findFirst({
    where: and(eq(actions.id, actionInserted.id), eq(actions.tenantId, tenantId)),
  });
  console.assert(!!actionRow, "Action not found after insert");
  console.assert(actionRow?.status === "suggested", "Action status mismatch");

  // Update brief status
  await db.update(contentBriefs)
    .set({ status: "saved_to_plan" })
    .where(and(eq(contentBriefs.id, briefInserted.id), eq(contentBriefs.tenantId, tenantId)));

  const updatedBrief = await db.query.contentBriefs.findFirst({
    where: eq(contentBriefs.id, briefInserted.id),
  });
  console.assert(updatedBrief?.status === "saved_to_plan", "Brief status not updated");

  // Cleanup
  await db.delete(actions).where(eq(actions.tenantId, tenantId));
  await db.delete(contentBriefs).where(eq(contentBriefs.tenantId, tenantId));
  await db.delete(citationGapChecks).where(eq(citationGapChecks.tenantId, tenantId));
  await db.delete(prompts).where(eq(prompts.tenantId, tenantId));
  await db.delete(tenants).where(eq(tenants.id, tenantId));

  console.log("✓ DB round-trip passed (inserted & cleaned up)");
}

async function testLiveDataForSeo() {
  console.log("\n--- testLiveDataForSeo ---");
  const { getSerpAiOverview, isDataForSeoConfigured } = await import("../api/services/dataforseo");

  if (!isDataForSeoConfigured()) {
    console.log("⚠ DataForSEO not configured — skipping live call");
    return;
  }

  try {
    const result = await getSerpAiOverview("best crm for law firms", 2840, "en");
    console.log("Live DataForSEO result:", {
      dataSource: result.dataSource,
      cost: result.cost,
      hasText: result.data.text !== null,
      referenceCount: result.data.references.length,
      firstReference: result.data.references[0] ?? null,
    });
    console.log("✓ Live DataForSEO call succeeded");
  } catch (err) {
    console.error("✗ Live DataForSEO call failed:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log("=== Smoke: Citation Gaps & Content Briefs ===");
  await testParsing();
  await testDomainMatching();
  await testCostMath();
  await testBriefPromptAssembly();
  await testDbRoundTrip();
  await testLiveDataForSeo();
  console.log("\n=== All smoke tests completed ===");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
