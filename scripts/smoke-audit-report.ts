/**
 * Smoke test — full Initial Audit assembly (api/services/audit-report.ts)
 *
 * EVERYTHING is mocked — no live DB, no DataForSEO, no Google APIs, no LLM,
 * no domain fetches:
 *  a. full-data tenant → every section populated, fresh gap check persisted
 *  b. no Google connected → firstParty not-connected states, ZERO API calls
 *  c. no prompts → category-template fallback keywords (ad hoc, not persisted)
 *  d. no scan → headlineScore null, document still assembles
 *  e. action-plan rules fire correctly (protected → WAF, low score → content,
 *     googleKeptCitations → GBP, missing llms.txt → install item)
 *  f. payload JSON round-trip
 *
 * Run: npx tsx scripts/smoke-audit-report.ts
 */

import type {
  AiReadiness,
  CitationGapCheck,
  ContentBrief,
  InitialAuditPayload,
  Integration,
  Prompt,
  Scan,
  Tenant,
} from "@db/schema";
import {
  assembleInitialAudit,
  buildActionPlan,
  type AuditApis,
  type AuditStore,
} from "../api/services/audit-report";
import { checkAiReadiness, type ReadinessFetcher } from "../api/services/readiness";
import { buildLlmsTxtDeliverable } from "../api/services/llmstxt";
import { reportReadyEmail } from "../api/services/email";
import type { CachedData } from "../api/services/dataforseo";

let failures = 0;
function assert(cond: unknown, label: string) {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}`);
  }
}

// ─── fixtures ────────────────────────────────────────────────────────────────

function makeTenant(overrides: Partial<Tenant> = {}): Tenant {
  return {
    id: 42,
    name: "Acme Law Group",
    industry: "Legal services",
    websiteUrl: "https://www.acmelaw.com/",
    plan: "report",
    whiteLabel: false,
    ingestToken: "asiq_test",
    status: "onboarding",
    auditPaid: true,
    businessCategory: "legal",
    businessDescription: "Acme Law Group is a boutique litigation firm in Austin.",
    profile: null,
    createdAt: new Date("2026-01-01"),
    ...overrides,
  } as Tenant;
}

function makePrompt(id: number, text: string): Prompt {
  return {
    id,
    tenantId: 42,
    text,
    category: "best_option",
    priority: 1,
    active: true,
    addedAt: new Date(),
  } as Prompt;
}

function makeScan(score: number | null): Scan | null {
  if (score === null) return null;
  return {
    id: 7,
    tenantId: 42,
    startedAt: new Date(),
    completedAt: new Date(),
    status: "complete",
    engineSet: ["ai_overviews"],
    metrics: {
      score,
      mentionRate: 40,
      recommendationShare: 30,
      citationStrength: 55,
      promptCoverage: 80,
      sentimentAccuracy: 90,
      leadGap: 12,
      engineScores: {},
      categoryRates: {},
    },
  } as Scan;
}

function makeIntegration(provider: Integration["provider"], resource: string | null): Integration {
  return {
    id: 1,
    tenantId: 42,
    provider,
    status: "connected",
    credentials: { accessToken: "x" },
    externalAccountId: resource,
    connectedAt: new Date(),
    createdAt: new Date(),
  } as unknown as Integration;
}

// ─── mock store ──────────────────────────────────────────────────────────────

interface StoreFixture {
  tenant: Tenant;
  prompts: Prompt[];
  brands: { name: string }[];
  scan: Scan | null;
  gapChecks: CitationGapCheck[];
  briefs: ContentBrief[];
  integrations: Partial<Record<string, Integration | null>>;
}

function makeStore(fx: StoreFixture) {
  const calls = { insertGapCheck: 0, insertBrief: 0, nextGapId: 100 };
  const store: AuditStore = {
    getTenant: async () => fx.tenant,
    listActivePrompts: async () => fx.prompts,
    listBrands: async () => fx.brands,
    latestCompleteScan: async () => fx.scan,
    recentGapChecks: async () => fx.gapChecks,
    mostRecentGapCheckAt: async () =>
      fx.gapChecks.length > 0 ? fx.gapChecks[0].checkedAt : null,
    insertGapCheck: async () => {
      calls.insertGapCheck++;
      return calls.nextGapId++;
    },
    listBriefs: async () => fx.briefs,
    insertBrief: async () => {
      calls.insertBrief++;
      return 200 + calls.insertBrief;
    },
    getIntegration: async (_tenantId, provider) => fx.integrations[provider] ?? null,
  };
  return { store, calls };
}

// ─── mock apis ───────────────────────────────────────────────────────────────

type AioFixture = {
  text: string | null;
  references: { domain: string; url: string; title: string }[];
};

interface ApiFixture {
  serp: Record<string, AioFixture>;
  costPerCall?: number;
  llmMarkdown?: string;
}

function makeApis(fx: ApiFixture) {
  const googleCalls = { token: 0, gscQuery: 0, ga4RunReport: 0, gbpPerformance: 0, gscGenerativeAiQuery: 0 };
  const apis: AuditApis = {
    serp: async (keyword): Promise<CachedData<AioFixture>> => {
      const data = fx.serp[keyword] ?? { text: null, references: [] };
      return {
        data,
        dataSource: "live",
        fetchedAt: new Date(),
        cost: fx.costPerCall ?? 0.03,
      };
    },
    dataForSeoConfigured: () => true,
    readiness: checkAiReadiness,
    llmsTxt: buildLlmsTxtDeliverable,
    llm: async () => fx.llmMarkdown ?? "# Content Brief\n\n- Do the thing.\n- Do it well.",
    llmConfigured: () => true,
    google: {
      token: async () => {
        googleCalls.token++;
        return {
          service: "gsc",
          accessToken: "mock",
          refreshToken: "mock",
          persistTokens: async () => {},
        };
      },
      gscQuery: async (_t, _site, _s, _e, dimensions) => {
        googleCalls.gscQuery++;
        if (dimensions.includes("page")) {
          return [
            { keys: ["https://acmelaw.com/"], clicks: 120, impressions: 4000, ctr: 0.03, position: 4 },
            { keys: ["https://acmelaw.com/services"], clicks: 80, impressions: 2100, ctr: 0.038, position: 5 },
          ];
        }
        return [{ keys: [], clicks: 200, impressions: 6100, ctr: 0.033, position: 4.5 }];
      },
      ga4RunReport: async (_t, _p, _s, _e, dimensions) => {
        googleCalls.ga4RunReport++;
        if (dimensions.includes("sessionDefaultChannelGroup")) {
          return {
            dimensions,
            metrics: ["sessions"],
            rows: [
              { dimensions: ["Organic Search"], metrics: [900] },
              { dimensions: ["Direct"], metrics: [400] },
            ],
          };
        }
        return { dimensions: [], metrics: ["sessions"], rows: [{ dimensions: [], metrics: [1300] }] };
      },
      gbpPerformance: async () => {
        googleCalls.gbpPerformance++;
        return [
          { metric: "BUSINESS_CALL_CLICKS", points: [{ date: "2026-06-01", value: 12 }] },
          { metric: "BUSINESS_DIRECTION_REQUESTS", points: [{ date: "2026-06-01", value: 34 }] },
          { metric: "WEBSITE_CLICKS", points: [{ date: "2026-06-01", value: 56 }] },
        ];
      },
      gscGenerativeAiQuery: async (_t, _s, _sd, _ed, dimensions) => {
        googleCalls.gscGenerativeAiQuery++;
        if (dimensions.includes("page")) {
          return [{ keys: ["https://acmelaw.com/"], clicks: 9, impressions: 300, ctr: 0.03 }];
        }
        return [{ keys: ["2026-06-01"], clicks: 9, impressions: 300, ctr: 0.03 }];
      },
    },
  };
  return { apis, googleCalls };
}

// ─── readiness fetch stub (allowed + LocalBusiness schema + no llms.txt) ─────

const okFetch: ReadinessFetcher = async (url) => {
  const body = url.endsWith("/robots.txt")
    ? "User-agent: *\nAllow: /\n"
    : url.endsWith("/llms.txt")
      ? { status: 404, text: "not found" }
      : {
          status: 200,
          text: '<html><head><script type="application/ld+json">{"@type":"LegalService","name":"Acme Law Group"}</script></head><body></body></html>',
        };
  const status = typeof body === "string" ? 200 : body.status;
  const text = typeof body === "string" ? body : body.text;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => text,
  };
};

// ─── a. full-data tenant → all sections populated ────────────────────────────

console.log("== a. full-data tenant — all sections ==");
{
  const tenant = makeTenant();
  const { store, calls } = makeStore({
    tenant,
    prompts: [makePrompt(1, "best personal injury lawyer in Austin"), makePrompt(2, "top rated law firm near Austin")],
    brands: [{ name: "Acme Law" }],
    scan: makeScan(72),
    gapChecks: [], // no fresh check → fresh sweep runs
    briefs: [],
    integrations: {
      gsc: makeIntegration("gsc", "https://www.acmelaw.com/"),
      ga4: makeIntegration("ga4", "123456789"),
      gbp: makeIntegration("gbp", JSON.stringify({ account: "accounts/1", location: "locations/2" })),
    },
  });
  const { apis, googleCalls } = makeApis({
    serp: {
      "best personal injury lawyer in Austin": {
        text: "Acme Law Group is a top choice…",
        references: [
          { domain: "acmelaw.com", url: "https://acmelaw.com/", title: "Acme Law Group" },
          { domain: "competitor-law.com", url: "https://competitor-law.com/a", title: "Competitor A" },
        ],
      },
      "top rated law firm near Austin": {
        text: "Here are top rated firms…",
        references: [
          { domain: "competitor-law.com", url: "https://competitor-law.com/b", title: "Competitor B" },
          { domain: "google.com", url: "https://google.com/maps/x", title: "Maps" },
        ],
      },
    },
  });

  const payload = await assembleInitialAudit(tenant.id, { store, apis, fetchImpl: okFetch });

  assert(payload.header.businessName === "Acme Law Group", "header: business name");
  assert(payload.header.domain === "acmelaw.com", "header: domain");
  assert(payload.header.categoryLabel === "Legal", "header: category label");
  assert(payload.header.headlineScore === 72, "header: headline score from latest scan");
  assert(payload.aiVisibility.state === "ok", "visibility: ok");
  assert(payload.aiVisibility.keywordsSource === "prompts", "visibility: tracked prompts");
  assert(payload.aiVisibility.summary.cited === 1, "visibility: 1 cited");
  assert(payload.aiVisibility.summary.absent === 1, "visibility: 1 absent");
  assert(payload.aiVisibility.score === 50, "visibility: score 50 (1 cited of 2 with AIO)");
  assert(calls.insertGapCheck === 2, "visibility: fresh sweep persisted 2 gap checks");
  assert(
    payload.competitorLeaderboard.state === "ok" &&
      payload.competitorLeaderboard.rows[0]?.domain === "competitor-law.com" &&
      payload.competitorLeaderboard.rows[0]?.citationCount === 2,
    "competitors: top domain aggregated, google.com excluded",
  );
  assert(payload.competitorLeaderboard.googleKeptCitations === false, "competitors: not google-kept");
  assert(payload.contentBriefs.state === "ok" && payload.contentBriefs.items.length === 1, "briefs: 1 generated for the gap");
  assert(calls.insertBrief === 1, "briefs: persisted (gapCheckId existed)");
  assert(payload.firstParty.gsc.connected && payload.firstParty.gsc.data?.clicks === 200, "gsc: connected with data");
  assert(payload.firstParty.gsc.data?.topPages.length === 2, "gsc: top pages");
  assert(payload.firstParty.ga4.connected && payload.firstParty.ga4.data?.sessions === 1300, "ga4: sessions");
  assert(payload.firstParty.ga4.data?.topChannels[0]?.channel === "Organic Search", "ga4: top channel");
  assert(
    payload.firstParty.gbp.data?.calls === 12 &&
      payload.firstParty.gbp.data?.directionRequests === 34 &&
      payload.firstParty.gbp.data?.websiteClicks === 56,
    "gbp: calls/directions/website clicks",
  );
  assert(payload.firstParty.gscAiSurfaces.data?.clicks === 9, "ai surfaces: clicks");
  assert(payload.readiness.state === "ok" && payload.readiness.readiness?.robotsTxt.status === "allowed", "readiness: allowed");
  assert(payload.readiness.readiness?.structuredData.status === "local_schema", "readiness: local schema");
  assert(payload.llmsTxt.content?.startsWith("# Acme Law Group"), "llms.txt: generated");
  assert(payload.llmsTxt.currentStatus === "missing", "llms.txt: missing on domain");
  assert(payload.actionPlan.length >= 5 && payload.actionPlan.length <= 8, `action plan: 5–8 items (got ${payload.actionPlan.length})`);
  assert(payload.executiveSummary.includes("72/100"), "exec summary: score sentence");
  assert(payload.executiveSummary.includes("competitor-law.com"), "exec summary: competitor sentence");
  assert(payload.meta.sectionsWithData === 9, `meta: 9/9 sections with data (got ${payload.meta.sectionsWithData})`);
  assert(payload.meta.sectionsTotal === 9, "meta: sections total");
  assert(payload.meta.auditCost > 0 && payload.meta.auditCost <= 0.1, `meta: audit cost within cap ($${payload.meta.auditCost})`);
  assert(
    googleCalls.token === 4,
    `google: token resolved per provider + AI surfaces re-resolve (got ${googleCalls.token})`,
  );

  // (f) JSON round-trip on the full-data payload.
  console.log("== f. JSON round-trip ==");
  const roundTripped = JSON.parse(JSON.stringify(payload)) as InitialAuditPayload;
  assert(JSON.stringify(roundTripped) === JSON.stringify(payload), "payload survives JSON round-trip");
}

// ─── b. no Google connected → no API calls ───────────────────────────────────

console.log("== b. no Google connected ==");
{
  const tenant = makeTenant();
  const { store } = makeStore({
    tenant,
    prompts: [makePrompt(1, "best personal injury lawyer in Austin")],
    brands: [],
    scan: makeScan(40),
    gapChecks: [],
    briefs: [],
    integrations: {}, // nothing connected
  });
  const { apis, googleCalls } = makeApis({
    serp: {
      "best personal injury lawyer in Austin": {
        text: "Firms…",
        references: [{ domain: "competitor-law.com", url: "https://competitor-law.com/a", title: "A" }],
      },
    },
  });
  const payload = await assembleInitialAudit(tenant.id, { store, apis, fetchImpl: okFetch });
  const fp = payload.firstParty;
  assert(!fp.gsc.connected && fp.gsc.data === undefined, "gsc: not connected, no data");
  assert(!fp.ga4.connected && !fp.gbp.connected && !fp.gscAiSurfaces.connected, "ga4/gbp/ai-surfaces: not connected");
  assert(fp.gsc.unlocks.length > 0 && fp.ga4.unlocks.length > 0 && fp.gbp.unlocks.length > 0, "unlocks copy present");
  assert(
    googleCalls.token === 0 &&
      googleCalls.gscQuery === 0 &&
      googleCalls.ga4RunReport === 0 &&
      googleCalls.gbpPerformance === 0 &&
      googleCalls.gscGenerativeAiQuery === 0,
    "ZERO Google API calls attempted",
  );
  assert(
    payload.actionPlan.some((a) => a.title === "Connect Google Search Console"),
    "action plan: connect-GSC recommendation",
  );
}

// ─── c. no prompts → category-template fallback ──────────────────────────────

console.log("== c. no prompts — category-template fallback ==");
{
  const tenant = makeTenant();
  const { store, calls } = makeStore({
    tenant,
    prompts: [],
    brands: [],
    scan: makeScan(55),
    gapChecks: [],
    briefs: [],
    integrations: {},
  });
  const { apis } = makeApis({
    costPerCall: 0.02, // 5 template queries × $0.02 = exactly at the $0.10 cap
    serp: {
      "best personal injury lawyer": {
        text: "Top picks…",
        references: [{ domain: "acmelaw.com", url: "https://acmelaw.com/", title: "Acme" }],
      },
    },
  });
  const payload = await assembleInitialAudit(tenant.id, { store, apis, fetchImpl: okFetch });
  assert(payload.aiVisibility.state === "ok", "visibility: ok via fallback");
  assert(payload.aiVisibility.keywordsSource === "category_templates", "visibility: category templates");
  assert(payload.aiVisibility.rows.length === 5, "visibility: 5 template queries checked");
  assert(payload.aiVisibility.note?.includes("Keywords not configured"), "visibility: not-configured note");
  assert(payload.aiVisibility.rows[0]?.keyword === "best personal injury lawyer", "visibility: legal national template #1");
  assert(calls.insertGapCheck === 0, "ad-hoc checks are NOT persisted (no prompts rows)");
}

// ─── d. no scan → headlineScore null, doc still assembles ────────────────────

console.log("== d. no scan — baseline document ==");
{
  const tenant = makeTenant();
  const { store } = makeStore({
    tenant,
    prompts: [],
    brands: [],
    scan: null,
    gapChecks: [],
    briefs: [],
    integrations: {},
  });
  const { apis } = makeApis({ serp: {} }); // every query → no AIO
  const payload = await assembleInitialAudit(tenant.id, { store, apis, fetchImpl: okFetch });
  assert(payload.header.headlineScore === null, "header: headlineScore null");
  assert(payload.aiVisibility.score === null, "visibility: score null (no AI answers)");
  assert(payload.executiveSummary.includes("baseline"), "exec summary: baseline framing");
  assert(payload.meta.sectionsWithData < 9, "meta: fewer sections with data");
  const roundTripped = JSON.parse(JSON.stringify(payload)) as InitialAuditPayload;
  assert(roundTripped.header.headlineScore === null, "null score survives JSON round-trip");
}

// ─── e. action-plan rules ────────────────────────────────────────────────────

console.log("== e. action-plan rules ==");
{
  // Real readiness check against a WAF-stubbed domain (403 robots, no schema).
  const protectedFetch: ReadinessFetcher = async (url) => {
    if (url.endsWith("/robots.txt")) {
      return { ok: false, status: 403, headers: { get: () => null }, text: async () => "Forbidden" };
    }
    if (url.endsWith("/llms.txt")) {
      return { ok: false, status: 404, headers: { get: () => null }, text: async () => "not found" };
    }
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => "<html><body>no schema</body></html>" };
  };
  const readiness: AiReadiness = await checkAiReadiness("acmelaw.com", { fetchImpl: protectedFetch });
  assert(readiness.robotsTxt.status === "protected", "readiness: protected (403)");
  assert(readiness.structuredData.status === "no_schema", "readiness: no schema");

  const emptyFirstParty = {
    gsc: { connected: false, unlocks: "x" },
    ga4: { connected: true, unlocks: "x" },
    gbp: { connected: true, unlocks: "x" },
    gscAiSurfaces: { connected: false, unlocks: "x" },
  };
  const plan = buildActionPlan({
    readiness,
    visibilityScore: 30,
    gapKeywords: ["best dui lawyer", "top rated law firm", "estate planning lawyer"],
    googleKeptCitations: true,
    topCompetitor: "competitor-law.com",
    llmsTxtStatus: "missing",
    firstParty: emptyFirstParty,
  });
  const titles = plan.map((p) => p.title);
  assert(titles.some((t) => t.includes("WAF/bot-defense")), "rule: protected → WAF item");
  assert(titles.some((t) => t === "Add LocalBusiness structured data"), "rule: no schema → structured data item");
  assert(
    titles.some((t) => t.includes('"best dui lawyer"') && t.includes('"top rated law firm"')),
    "rule: low score → content item targeting top 2 gap keywords",
  );
  assert(titles.some((t) => t === "Google Business Profile optimization"), "rule: googleKeptCitations → GBP item");
  assert(titles.some((t) => t === "Install the attached llms.txt"), "rule: llms.txt missing → install item");
  assert(titles.some((t) => t === "Connect Google Search Console"), "rule: GSC not connected → connect item");
  assert(plan.length >= 5 && plan.length <= 8, `plan: 5–8 items (got ${plan.length})`);
  const order = { high: 0, medium: 1, low: 2 } as const;
  assert(
    plan.every((p, i) => i === 0 || order[p.priority] >= order[plan[i - 1].priority]),
    "plan: sorted high → medium → low",
  );

  // blocked robots → unblock item (not the WAF one).
  const blockedPlan = buildActionPlan({
    readiness: {
      robotsTxt: { status: "blocked", blockedBots: ["GPTBot", "ClaudeBot"], note: "" },
      structuredData: { status: "local_schema", schemaTypes: ["LegalService"], note: "" },
      llmsTxt: { status: "present", note: "" },
      checkedAt: new Date().toISOString(),
    },
    visibilityScore: 90,
    gapKeywords: [],
    googleKeptCitations: false,
    topCompetitor: null,
    llmsTxtStatus: "present",
    firstParty: {
      gsc: { connected: true, unlocks: "x" },
      ga4: { connected: true, unlocks: "x" },
      gbp: { connected: true, unlocks: "x" },
      gscAiSurfaces: { connected: true, unlocks: "x" },
    },
  });
  const blockedTitles = blockedPlan.map((p) => p.title);
  assert(blockedTitles.some((t) => t === "Unblock AI crawlers in robots.txt"), "rule: blocked → unblock item");
  assert(!blockedTitles.some((t) => t.includes("WAF")), "rule: blocked ≠ WAF item");
  assert(!blockedTitles.some((t) => t.includes("Connect Google")), "rule: nothing to connect when all connected");
}

// ─── approve email: summary + portal link, NOT the whole document ────────────

console.log("== approve email shape ==");
{
  const { subject, html } = reportReadyEmail({
    clientName: "Acme Law Group",
    reportType: "Initial Audit",
    periodLabel: "Initial audit · June 2026",
    portalUrl: "https://aisearchiq.net/app/audit/123",
    auditSummary: {
      score: 72,
      findings: ["Add LocalBusiness structured data", "Install the attached llms.txt"],
    },
    llmsTxtAttached: { domain: "acmelaw.com" },
  });
  assert(subject.includes("Initial Audit"), "email: subject mentions the audit");
  assert(html.includes(">72</span>"), "email: score block");
  assert(html.includes("Add LocalBusiness structured data"), "email: top finding 1");
  assert(html.includes("Install the attached llms.txt"), "email: top finding 2");
  assert(html.includes('href="https://aisearchiq.net/app/audit/123"'), "email: portal audit link");
  assert(html.includes("View your full audit report"), "email: audit CTA label");
  assert(html.includes("acmelaw.com/llms.txt"), "email: llms.txt placement note");
  assert(!html.includes("Executive summary"), "email: does NOT embed the document");
}

console.log(failures === 0 ? "\nAll audit-report checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
