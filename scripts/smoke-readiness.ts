/**
 * Smoke test — AI Readiness checks in the Snapshot (zero-cost, plain HTTP)
 *
 * EVERYTHING is mocked — no live domain fetches, no DataForSEO spend:
 *  a. robots.txt blocks GPTBot via an explicit group → blocked
 *  b. robots.txt blocks all AI bots via `User-agent: *` + Disallow: / → blocked
 *  c. robots.txt absent (404) → no_robots_txt (pass)
 *  d. malformed robots.txt → parses leniently, nothing blocked → allowed
 *  e. JSON-LD with Dentist inside @graph → local_schema
 *  f. JSON-LD other-only (Organization/WebSite) → other_schema
 *  g. no JSON-LD → no_schema
 *  h. malformed JSON-LD block skipped, valid sibling still parsed
 *  i. llms.txt present (>50 chars) / missing (404)
 *  j. fetch timeout / network failure → unknown everywhere, never throws
 *  k. www fallback + redirect following
 *  l. executeSnapshotRun composition → shape includes readiness
 *
 * Run: npx tsx scripts/smoke-readiness.ts
 */

import {
  AI_CRAWLER_BOTS,
  checkAiReadiness,
  extractJsonLdTypes,
  isBotBlocked,
  parseRobotsGroups,
  type ReadinessFetcher,
} from "../api/services/readiness";
import { executeSnapshotRun } from "../api/snapshot-router";

let failures = 0;
function assert(cond: unknown, label: string) {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}`);
  }
}

// ─── Mock fetch plumbing ────────────────────────────────────────────────────

type MockRoute =
  | { status: number; body: string }
  | { redirectTo: string }
  | "network_error";

function mockFetch(routes: Record<string, MockRoute>): ReadinessFetcher {
  return async (url) => {
    const route = routes[url];
    if (!route || route === "network_error") {
      throw new Error("mock network error / timeout");
    }
    if ("redirectTo" in route) {
      return {
        ok: false,
        status: 301,
        headers: { get: (n) => (n.toLowerCase() === "location" ? route.redirectTo : null) },
        text: async () => "",
      };
    }
    return {
      ok: route.status >= 200 && route.status < 300,
      status: route.status,
      headers: { get: () => null },
      text: async () => route.body,
    };
  };
}

const BLOCK_GPTBOT = `User-agent: GPTBot
Disallow: /

User-agent: *
Disallow: /admin/
`;

const BLOCK_STAR = `User-agent: *
Disallow: /
`;

const CLEAN_ROBOTS = `User-agent: *
Disallow: /admin/
Allow: /
Sitemap: https://example.com/sitemap.xml
`;

const MALFORMED_ROBOTS = `this is not a robots file
Disallow without colon
User-agent:
:broken
# only comments remain
`;

const HTML_DENTIST_GRAPH = `<!doctype html><html><head>
<script type="application/ld+json">
{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Smile"},{"@type":"Dentist","name":"Smile Studio","address":{"@type":"PostalAddress"}}]}
</script>
</head><body>hi</body></html>`;

const HTML_OTHER_SCHEMA = `<!doctype html><html><head>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme"}</script>
</head><body>hi</body></html>`;

const HTML_NO_SCHEMA = `<!doctype html><html><head><title>plain</title></head><body>no scripts</body></html>`;

const HTML_MIXED_SCHEMA = `<!doctype html><html><head>
<script type="application/ld+json">{broken json,,,</script>
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"LegalService","name":"Northwind Law"}
</script>
</head><body>hi</body></html>`;

const LLMS_TXT = "# Acme\n\nAcme is a consulting firm in Austin, TX serving small businesses nationwide.";

const DOMAIN = "example.com";

/** Route table for a fully-passing site. */
function routesFor(overrides: Partial<Record<string, MockRoute>>): Record<string, MockRoute> {
  return {
    [`https://${DOMAIN}/robots.txt`]: { status: 200, body: CLEAN_ROBOTS },
    [`https://${DOMAIN}/`]: { status: 200, body: HTML_DENTIST_GRAPH },
    [`https://${DOMAIN}/llms.txt`]: { status: 200, body: LLMS_TXT },
    ...overrides,
  };
}

// ─── (a–d) robots.txt AI-crawler rules ──────────────────────────────────────

async function testRobots() {
  console.log("\n--- (a) explicit GPTBot group → blocked ---");
  const groupsA = parseRobotsGroups(BLOCK_GPTBOT);
  assert(isBotBlocked(groupsA, "GPTBot"), "GPTBot blocked by its own group");
  assert(!isBotBlocked(groupsA, "ClaudeBot"), "ClaudeBot allowed (only /admin/ disallowed via *)");
  const rA = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(routesFor({ [`https://${DOMAIN}/robots.txt`]: { status: 200, body: BLOCK_GPTBOT } })),
  });
  assert(rA.robotsTxt.status === "blocked", `status blocked (got ${rA.robotsTxt.status})`);
  assert(
    rA.robotsTxt.blockedBots.length === 1 && rA.robotsTxt.blockedBots[0] === "GPTBot",
    `only GPTBot listed (got ${rA.robotsTxt.blockedBots.join(",")})`,
  );

  console.log("--- (b) User-agent: * + Disallow: / → all bots blocked ---");
  const groupsB = parseRobotsGroups(BLOCK_STAR);
  assert(
    AI_CRAWLER_BOTS.every((bot) => isBotBlocked(groupsB, bot)),
    "wildcard group blocks every AI bot",
  );
  const rB = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(routesFor({ [`https://${DOMAIN}/robots.txt`]: { status: 200, body: BLOCK_STAR } })),
  });
  assert(rB.robotsTxt.status === "blocked", "status blocked via wildcard");
  assert(rB.robotsTxt.blockedBots.length === AI_CRAWLER_BOTS.length, "all 6 bots listed");

  console.log("--- (c) robots.txt absent → no_robots_txt (pass) ---");
  const rC = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(routesFor({ [`https://${DOMAIN}/robots.txt`]: { status: 404, body: "not found" } })),
  });
  assert(rC.robotsTxt.status === "no_robots_txt", `no_robots_txt (got ${rC.robotsTxt.status})`);
  assert(rC.robotsTxt.note.includes("crawlers default to allowed"), "note explains default-allowed");

  console.log("--- (d) malformed robots.txt → allowed (nothing parseable blocks) ---");
  const groupsD = parseRobotsGroups(MALFORMED_ROBOTS);
  assert(groupsD.every((g) => g.disallow.length === 0), "no usable disallow rules parsed");
  const rD = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(routesFor({ [`https://${DOMAIN}/robots.txt`]: { status: 200, body: MALFORMED_ROBOTS } })),
  });
  assert(rD.robotsTxt.status === "allowed", `allowed (got ${rD.robotsTxt.status})`);

  const rClean = await checkAiReadiness(DOMAIN, { fetchImpl: mockFetch(routesFor({})) });
  assert(rClean.robotsTxt.status === "allowed", "clean robots.txt → allowed");
}

// ─── (e–h) homepage JSON-LD ─────────────────────────────────────────────────

async function testStructuredData() {
  console.log("\n--- (e) Dentist inside @graph → local_schema ---");
  const types = extractJsonLdTypes(HTML_DENTIST_GRAPH);
  assert(types.includes("Dentist") && types.includes("WebSite"), "@graph types collected");
  assert(types.includes("PostalAddress"), "nested types collected");
  const rE = await checkAiReadiness(DOMAIN, { fetchImpl: mockFetch(routesFor({})) });
  assert(rE.structuredData.status === "local_schema", `local_schema (got ${rE.structuredData.status})`);
  assert(rE.structuredData.note.startsWith("Dentist"), `note reports Dentist (got "${rE.structuredData.note}")`);

  console.log("--- (f) other-only JSON-LD → other_schema ---");
  const rF = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(routesFor({ [`https://${DOMAIN}/`]: { status: 200, body: HTML_OTHER_SCHEMA } })),
  });
  assert(rF.structuredData.status === "other_schema", `other_schema (got ${rF.structuredData.status})`);
  assert(rF.structuredData.schemaTypes.includes("Organization"), "types still reported");

  console.log("--- (g) no JSON-LD → no_schema ---");
  const rG = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(routesFor({ [`https://${DOMAIN}/`]: { status: 200, body: HTML_NO_SCHEMA } })),
  });
  assert(rG.structuredData.status === "no_schema", `no_schema (got ${rG.structuredData.status})`);

  console.log("--- (h) malformed JSON-LD block skipped, valid sibling parsed ---");
  const typesH = extractJsonLdTypes(HTML_MIXED_SCHEMA);
  assert(typesH.length === 1 && typesH[0] === "LegalService", `malformed block skipped (got ${typesH.join(",")})`);
  const rH = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(routesFor({ [`https://${DOMAIN}/`]: { status: 200, body: HTML_MIXED_SCHEMA } })),
  });
  assert(rH.structuredData.status === "local_schema", "LegalService is a LocalBusiness subtype");
}

// ─── (i) llms.txt ───────────────────────────────────────────────────────────

async function testLlmsTxt() {
  console.log("\n--- (i) llms.txt present / missing ---");
  const rPresent = await checkAiReadiness(DOMAIN, { fetchImpl: mockFetch(routesFor({})) });
  assert(rPresent.llmsTxt.status === "present", `present (got ${rPresent.llmsTxt.status})`);
  assert(
    rPresent.llmsTxt.note.includes("easy early win"),
    "option-A framing in present note",
  );
  const rMissing = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(routesFor({ [`https://${DOMAIN}/llms.txt`]: { status: 404, body: "" } })),
  });
  assert(rMissing.llmsTxt.status === "missing", `missing (got ${rMissing.llmsTxt.status})`);
  assert(
    rMissing.llmsTxt.note.includes("easy early win") &&
      rMissing.llmsTxt.note.includes("Initial Audit"),
    "option-A framing in missing note",
  );
  const rShort = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(routesFor({ [`https://${DOMAIN}/llms.txt`]: { status: 200, body: "too short" } })),
  });
  assert(rShort.llmsTxt.status === "missing", "trivially short llms.txt counts as missing");
}

// ─── (j) failure paths → unknown, never throws ──────────────────────────────

async function testFailurePaths() {
  console.log("\n--- (j) timeouts / network failures → unknown, never throws ---");
  const dead = mockFetch({
    [`https://${DOMAIN}/robots.txt`]: "network_error",
    [`https://www.${DOMAIN}/robots.txt`]: "network_error",
    [`https://${DOMAIN}/`]: "network_error",
    [`https://www.${DOMAIN}/`]: "network_error",
    [`https://${DOMAIN}/llms.txt`]: "network_error",
    [`https://www.${DOMAIN}/llms.txt`]: "network_error",
  });
  const r = await checkAiReadiness(DOMAIN, { fetchImpl: dead });
  assert(r.robotsTxt.status === "unknown", "robotsTxt unknown on timeout");
  assert(r.structuredData.status === "unknown", "structuredData unknown on timeout");
  assert(r.llmsTxt.status === "unknown", "llmsTxt unknown on timeout");
  assert(typeof r.checkedAt === "string" && !Number.isNaN(Date.parse(r.checkedAt)), "checkedAt is ISO");
  const hostile = await checkAiReadiness("127.0.0.1");
  assert(
    hostile.robotsTxt.status === "unknown" && hostile.structuredData.status === "unknown",
    "IP literal rejected without fetching (SSRF guard)",
  );
}

// ─── (k) www fallback + redirects ───────────────────────────────────────────

async function testFallbackAndRedirects() {
  console.log("\n--- (k) www fallback + redirect following ---");
  const r = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(
      routesFor({
        // Apex dies → www serves the file.
        [`https://${DOMAIN}/robots.txt`]: "network_error",
        [`https://www.${DOMAIN}/robots.txt`]: { status: 200, body: BLOCK_GPTBOT },
      }),
    ),
  });
  assert(r.robotsTxt.status === "blocked", "www fallback used when apex fails");
  assert(r.robotsTxt.blockedBots[0] === "GPTBot", "fallback content parsed");

  const rRedirect = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(
      routesFor({
        [`https://${DOMAIN}/robots.txt`]: { redirectTo: `https://www.${DOMAIN}/robots.txt` },
        [`https://www.${DOMAIN}/robots.txt`]: { status: 200, body: CLEAN_ROBOTS },
      }),
    ),
  });
  assert(rRedirect.robotsTxt.status === "allowed", "redirect followed to final robots.txt");
}

// ─── (l) executeSnapshotRun composition → shape includes readiness ──────────

async function testRunComposition() {
  console.log("\n--- (l) executeSnapshotRun → result shape includes readiness ---");
  const run = await executeSnapshotRun({
    domain: DOMAIN,
    category: "legal",
    city: "Austin",
    fetchAio: async () => ({
      text: "Top lawyers…",
      references: [{ domain: "rival.com", url: "https://rival.com/x", title: "Rival" }],
      cost: 0.002,
    }),
    fetchWeb: mockFetch(
      routesFor({ [`https://${DOMAIN}/robots.txt`]: { status: 200, body: BLOCK_GPTBOT } }),
    ),
  });
  assert(run.execution.results.length === 5, "5 query results");
  assert(run.execution.score === 0, "score computed");
  assert(!!run.readiness, "readiness present in run result");
  assert(run.readiness.robotsTxt.status === "blocked", "robotsTxt check ran in composition");
  assert(run.readiness.structuredData.status === "local_schema", "structuredData check ran");
  assert(run.readiness.llmsTxt.status === "present", "llmsTxt check ran");
  assert(Array.isArray(run.readiness.robotsTxt.blockedBots), "blockedBots array present");
}

// ─── main ───────────────────────────────────────────────────────────────────

// ─── (h) bot defense (401/403) → "protected" status ─────────────────────────

async function testProtected() {
  const r403 = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(
      routesFor({
        [`https://${DOMAIN}/robots.txt`]: { status: 403, body: "Forbidden" },
        [`https://www.${DOMAIN}/robots.txt`]: { status: 403, body: "Forbidden" },
        [`https://${DOMAIN}/`]: { status: 403, body: "Forbidden" },
        [`https://www.${DOMAIN}/`]: { status: 403, body: "Forbidden" },
      }),
    ),
  });
  assert(r403.robotsTxt.status === "protected", `robots 403 → protected (got ${r403.robotsTxt.status})`);
  assert(r403.robotsTxt.note.includes("bot defense"), "robots note names bot defense");
  assert(
    r403.structuredData.status === "protected",
    `homepage 403 → protected (got ${r403.structuredData.status})`,
  );
  assert(r403.structuredData.note.includes("bot defense"), "schema note names bot defense");

  const r401 = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(
      routesFor({
        [`https://${DOMAIN}/robots.txt`]: { status: 401, body: "Unauthorized" },
        [`https://www.${DOMAIN}/robots.txt`]: { status: 401, body: "Unauthorized" },
      }),
    ),
  });
  assert(r401.robotsTxt.status === "protected", `robots 401 → protected (got ${r401.robotsTxt.status})`);

  const r500 = await checkAiReadiness(DOMAIN, {
    fetchImpl: mockFetch(
      routesFor({
        [`https://${DOMAIN}/robots.txt`]: { status: 500, body: "err" },
        [`https://www.${DOMAIN}/robots.txt`]: { status: 500, body: "err" },
      }),
    ),
  });
  assert(r500.robotsTxt.status === "unknown", `robots 500 stays unknown (got ${r500.robotsTxt.status})`);
}

async function main() {
  console.log("=== Smoke: AI Readiness checks (fully mocked) ===");
  await testRobots();
  await testStructuredData();
  await testLlmsTxt();
  await testFailurePaths();
  await testFallbackAndRedirects();
  await testRunComposition();
  await testProtected();
  if (failures > 0) {
    console.error(`\n=== ${failures} assertion(s) FAILED ===`);
    process.exit(1);
  }
  console.log("\n=== All readiness smoke tests passed ===");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
