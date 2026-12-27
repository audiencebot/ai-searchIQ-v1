/**
 * Smoke test — Free AI Visibility Snapshot (public lead magnet)
 *
 * Mocked DataForSEO fetcher throughout (no spend):
 *  a. AIO present + domain cited everywhere → score 100 path
 *  b. AIO present + absent → competitor reveal = most frequent cited domain
 *  c. Zero AI Overviews → score null ("no AI answers yet") state
 *  d. Rate-limit math (3/IP/hour + global daily cap)
 *  e. Query templates for all 8 categories → 5 valid queries, with/without city
 *  f. Domain validation / www-subdomain-tolerant matching
 *  g. DB round-trip on snapshot_leads (schema.ts ↔ live table), cleaned up
 *
 * Run: npx tsx scripts/smoke-snapshot.ts
 */

import { eq } from "drizzle-orm";
import { BUSINESS_CATEGORIES, type BusinessCategory } from "../contracts/constants";
import {
  buildSnapshotQueries,
  checkSnapshotRateLimits,
  domainsMatch,
  executeSnapshot,
  normalizeVisitorDomain,
  pickTopCompetitor,
  scoreSnapshot,
  type SnapshotAioFetcher,
  type SnapshotAioFetchResult,
} from "../api/snapshot-router";
import { getDb } from "../api/queries/connection";
import { snapshotLeads } from "../db/schema";

let failures = 0;
function assert(cond: unknown, label: string) {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}`);
  }
}

const ref = (domain: string) => ({
  domain,
  url: `https://${domain}/page`,
  title: `${domain} page`,
});

function mockFetcher(
  plan: Record<string, SnapshotAioFetchResult>,
  fallback: SnapshotAioFetchResult = { text: null, references: [], cost: 0.002 },
): SnapshotAioFetcher {
  return async (query) => plan[query] ?? fallback;
}

// ─── (a) AIO present + cited everywhere → 100 ───────────────────────────────

async function testScore100() {
  console.log("\n--- (a) AIO present + domain cited → score 100 ---");
  const queries = buildSnapshotQueries("legal", "Austin");
  const plan: Record<string, SnapshotAioFetchResult> = {};
  for (const q of queries) {
    plan[q] = {
      text: "Here are top lawyers…",
      references: [ref("northwindlaw.com"), ref("www.bigfirm.com"), ref("blog.northwindlaw.com")],
      cost: 0.002,
    };
  }
  const exec = await executeSnapshot({
    domain: "northwindlaw.com",
    category: "legal",
    city: "Austin",
    fetchAio: mockFetcher(plan),
  });
  assert(exec.results.every((r) => r.aioPresent && r.cited), "all 5 queries cited (www/subdomain tolerant)");
  assert(exec.score === 100, `score is 100 (got ${exec.score})`);
  assert(exec.topCompetitor === "bigfirm.com", `topCompetitor strips www (got ${exec.topCompetitor})`);
  assert(Math.abs(exec.runCost - 0.01) < 1e-9, `runCost sums 5 calls (got ${exec.runCost})`);
}

// ─── (b) AIO present + absent → most frequent competitor ────────────────────

async function testCompetitorReveal() {
  console.log("\n--- (b) absent → competitor reveal = most frequent ---");
  const queries = buildSnapshotQueries("medical_dental", "Denver");
  const plan: Record<string, SnapshotAioFetchResult> = {};
  queries.forEach((q, i) => {
    // smilestudio.com cited in 3 queries, brightdental.com in 2, visitor never.
    const refs = i < 3 ? [ref("smilestudio.com"), ref("brightdental.com")] : [ref("smilestudio.com")];
    plan[q] = { text: "Top dentists…", references: refs, cost: 0.002 };
  });
  const exec = await executeSnapshot({
    domain: "mydentalpractice.com",
    category: "medical_dental",
    city: "Denver",
    fetchAio: mockFetcher(plan),
  });
  assert(exec.score === 0, `score 0 when never cited (got ${exec.score})`);
  assert(
    exec.topCompetitor === "smilestudio.com",
    `most frequent competitor revealed (got ${exec.topCompetitor})`,
  );
  // Most-frequent math ignores duplicate citations within one query.
  const dedup = pickTopCompetitor(
    [
      { query: "q1", aioPresent: true, cited: false, citedDomains: ["a.com", "a.com"] },
      { query: "q2", aioPresent: true, cited: false, citedDomains: ["b.com"] },
      { query: "q3", aioPresent: true, cited: false, citedDomains: ["b.com"] },
    ],
    "visitor.com",
  );
  assert(dedup === "b.com", `per-query dedup wins (got ${dedup})`);
}

// ─── (c) zero AIO → score null ──────────────────────────────────────────────

async function testNoAio() {
  console.log("\n--- (c) zero AI Overviews → score null state ---");
  const exec = await executeSnapshot({
    domain: "example.com",
    category: "consulting",
    city: null,
    fetchAio: mockFetcher({}), // fallback = no text, no references
  });
  assert(exec.results.every((r) => !r.aioPresent), "all queries no_aio");
  assert(exec.score === null, `score null (got ${exec.score})`);
  assert(exec.topCompetitor === null, "no competitor revealed");
  assert(
    scoreSnapshot([
      { query: "q", aioPresent: false, cited: false, citedDomains: [] },
      { query: "q2", aioPresent: true, cited: true, citedDomains: ["example.com"] },
    ]) === 100,
    "denominator = AIO-present queries only",
  );
}

// ─── (d) rate-limit math ────────────────────────────────────────────────────

function testRateLimits() {
  console.log("\n--- (d) rate-limit math ---");
  const allowed = checkSnapshotRateLimits({ ipRunsLastHour: 2, runsToday: 199, dailyCap: 200 });
  assert(allowed.allowed === true, "2 runs/hour + 199/day → allowed");
  const ipBlocked = checkSnapshotRateLimits({ ipRunsLastHour: 3, runsToday: 10, dailyCap: 200 });
  assert(!ipBlocked.allowed && ipBlocked.reason === "ip", "3rd+ run in an hour → ip block");
  const capBlocked = checkSnapshotRateLimits({ ipRunsLastHour: 0, runsToday: 200, dailyCap: 200 });
  assert(!capBlocked.allowed && capBlocked.reason === "global", "200th run today → global cap");
  const ipFirst = checkSnapshotRateLimits({ ipRunsLastHour: 5, runsToday: 500, dailyCap: 200 });
  assert(!ipFirst.allowed && ipFirst.reason === "ip", "IP limit checked before global cap");
  const envCap = process.env.SNAPSHOT_DAILY_CAP;
  process.env.SNAPSHOT_DAILY_CAP = "7";
  return import("../api/snapshot-router").then((m) => {
    assert(m.snapshotDailyCap() === 7, "SNAPSHOT_DAILY_CAP env override honored");
    if (envCap === undefined) delete process.env.SNAPSHOT_DAILY_CAP;
    else process.env.SNAPSHOT_DAILY_CAP = envCap;
    assert(m.snapshotDailyCap() === 200, "default cap is 200");
  });
}

// ─── (e) query templates — all 8 categories, with/without city ──────────────

function testTemplates() {
  console.log("\n--- (e) query templates for all 8 categories ---");
  for (const category of BUSINESS_CATEGORIES as readonly BusinessCategory[]) {
    const withCity = buildSnapshotQueries(category, "Austin, TX");
    const withoutCity = buildSnapshotQueries(category, null);
    const bare = buildSnapshotQueries(category, "   ");
    assert(withCity.length === 5, `${category}: 5 queries with city`);
    assert(
      withCity.every((q) => q.includes("Austin, TX") && !q.includes("{city}") && q.length > 10),
      `${category}: city interpolated into every query`,
    );
    assert(withoutCity.length === 5, `${category}: 5 queries without city`);
    assert(
      withoutCity.every((q) => !q.includes("{city}") && !q.includes("undefined") && q.trim().length > 5),
      `${category}: national phrasing is valid`,
    );
    assert(
      bare.every((q, i) => q === withoutCity[i]),
      `${category}: blank city falls back to national phrasing`,
    );
    assert(new Set(withCity).size === 5 && new Set(withoutCity).size === 5, `${category}: queries are unique`);
  }
}

// ─── (f) domain validation + matching ───────────────────────────────────────

function testDomains() {
  console.log("\n--- (f) domain validation / matching ---");
  assert(normalizeVisitorDomain("HTTPS://www.NorthwindLaw.com/path?q=1") === "northwindlaw.com", "strips protocol, www, path");
  assert(normalizeVisitorDomain("northwindlaw.com") === "northwindlaw.com", "bare domain passes");
  assert(normalizeVisitorDomain("blog.northwindlaw.com") === "blog.northwindlaw.com", "subdomain passes");
  assert(normalizeVisitorDomain("not a domain") === null, "spaces rejected");
  assert(normalizeVisitorDomain("localhost") === null, "TLD-less rejected");
  assert(normalizeVisitorDomain("evil..com") === null, "double dot rejected");
  assert(domainsMatch("www.northwindlaw.com", "northwindlaw.com"), "www-tolerant match");
  assert(domainsMatch("blog.northwindlaw.com", "northwindlaw.com"), "subdomain match");
  assert(!domainsMatch("evil-northwindlaw.com", "northwindlaw.com"), "no partial-name false positive");
}

// ─── (g) DB round-trip (schema ↔ live table) ────────────────────────────────

async function testDbRoundTrip() {
  console.log("\n--- (g) snapshot_leads DB round-trip ---");
  const db = getDb();
  const [inserted] = await db
    .insert(snapshotLeads)
    .values({
      domain: "smoke-snapshot.example.com",
      category: "legal",
      city: "Testville",
      score: 40,
      resultsJson: [
        { query: "best lawyer in Testville", aioPresent: true, cited: false, citedDomains: ["a.com"] },
      ],
      readinessJson: {
        robotsTxt: { status: "allowed", blockedBots: [], note: "AI crawlers can read your site" },
        structuredData: { status: "local_schema", schemaTypes: ["Dentist"], note: "Dentist schema declares the business type" },
        llmsTxt: { status: "missing", note: "no llms.txt — an easy early win few businesses have — we create one as part of every Initial Audit" },
        checkedAt: new Date().toISOString(),
      },
      runCost: 0.01,
      ipHash: "smoke".padEnd(64, "0"),
    })
    .$returningId();
  const row = await db.query.snapshotLeads.findFirst({ where: eq(snapshotLeads.id, inserted.id) });
  assert(!!row, "row inserted and read back");
  assert(row?.email === null, "email null until gate");
  assert(row?.score === 40, "score persisted");
  assert(row?.resultsJson[0]?.citedDomains[0] === "a.com", "resultsJson round-trips");
  assert(row?.readinessJson?.robotsTxt.status === "allowed", "readinessJson round-trips (new column)");
  assert(row?.readinessJson?.llmsTxt.note.includes("easy early win"), "readiness llms.txt note intact");

  // Unlock path: email update
  await db
    .update(snapshotLeads)
    .set({ email: "smoke@example.com" })
    .where(eq(snapshotLeads.id, inserted.id));
  const updated = await db.query.snapshotLeads.findFirst({ where: eq(snapshotLeads.id, inserted.id) });
  assert(updated?.email === "smoke@example.com", "email gate update works");

  await db.delete(snapshotLeads).where(eq(snapshotLeads.id, inserted.id));
  const gone = await db.query.snapshotLeads.findFirst({ where: eq(snapshotLeads.id, inserted.id) });
  assert(!gone, "test row cleaned up");
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log("=== Smoke: Free AI Visibility Snapshot ===");
  await testScore100();
  await testCompetitorReveal();
  await testNoAio();
  await testRateLimits();
  testTemplates();
  testDomains();
  await testDbRoundTrip();
  if (failures > 0) {
    console.error(`\n=== ${failures} assertion(s) FAILED ===`);
    process.exit(1);
  }
  console.log("\n=== All smoke tests passed ===");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
