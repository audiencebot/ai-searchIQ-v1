import { and, desc, eq, gte } from "drizzle-orm";
import {
  BUSINESS_CATEGORIES,
  BUSINESS_CATEGORY_LABELS,
  type BusinessCategory,
} from "@contracts/constants";
import {
  brands,
  citationGapChecks,
  contentBriefs,
  integrations,
  prompts,
  tenants,
} from "@db/schema";
import type {
  AiReadiness,
  AuditActionItem,
  AuditBriefItem,
  AuditCitedDomain,
  AuditFirstParty,
  AuditKeywordRow,
  CitationGapCheck,
  ContentBrief,
  InitialAuditPayload,
  Integration,
  Prompt,
  Scan,
  Tenant,
} from "@db/schema";
import { getDb } from "../queries/connection";
import { findLatestCompleteScan } from "../queries/tenancy";
import { classifyGapStatus, normalizeDomain } from "../citations-router";
import { buildSnapshotQueries, GOOGLE_OWNED } from "../snapshot-router";
import { getSerpAiOverview, isDataForSeoConfigured } from "./dataforseo";
import { callLlm, isLlmConfigured } from "./llm";
import { checkAiReadiness, type ReadinessFetcher } from "./readiness";
import {
  buildLlmsTxtDeliverable,
  domainFromWebsiteUrl,
  type LlmsTxtDeliverable,
  type LlmsTxtTenant,
} from "./llmstxt";
import {
  clampGenerativeAiStartDate,
  ga4RunReport,
  gbpPerformance,
  getGoogleTokenContext,
  GoogleApiError,
  GoogleNotConnectedError,
  gscGenerativeAiQuery,
  gscQuery,
  parseGbpResource,
  type GoogleTokenContext,
} from "./google";

/**
 * Initial Audit assembly — the complete $399 deliverable document.
 *
 * `assembleInitialAudit(tenantId)` gathers every section from live data and
 * NEVER throws: each section degrades to an explicit state (missing
 * integration → `{ connected: false }`, no prompts → category-template
 * fallback, failed check → `unavailable` + note). All side-effecting access
 * (DB + third-party APIs) sits behind injectable `AuditStore` / `AuditApis`
 * so smoke tests run the full assembly with mocks and zero live calls.
 *
 * Spend control: at most AUDIT_MAX_KEYWORDS DataForSEO SERP calls and never
 * more than AUDIT_COST_CAP_USD per audit; the actual cost lands in
 * payload.meta.auditCost. Gap checks are only re-run when the newest check is
 * older than GAP_CHECK_FRESH_HOURS — otherwise the existing rows are reused.
 */

export const AUDIT_MAX_KEYWORDS = 10;
export const AUDIT_COST_CAP_USD = 0.1;
/** Conservative per-call estimate used for the pre-call cap check — actual
 * DataForSEO AIO cost (~$0.003) is lower, so actual spend stays under the cap. */
export const AUDIT_COST_ESTIMATE_PER_KEYWORD = 0.01;
export const GAP_CHECK_FRESH_HOURS = 24;
export const FIRST_PARTY_DAYS = 28;

const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Injectable dependencies ────────────────────────────────────────────────

/** Internal per-keyword result (richer than the payload row: ids + AIO text
 * feed content-brief generation; never serialized into the payload). */
interface InternalGapRow extends AuditKeywordRow {
  gapCheckId: number | null;
  aioText: string | null;
}

export interface AuditStore {
  getTenant(tenantId: number): Promise<Tenant | null>;
  listActivePrompts(tenantId: number): Promise<Prompt[]>;
  listBrands(tenantId: number): Promise<{ name: string }[]>;
  latestCompleteScan(tenantId: number): Promise<Scan | null>;
  /** Gap checks within the window, newest first (not yet deduped). */
  recentGapChecks(tenantId: number, since: Date): Promise<CitationGapCheck[]>;
  /** Newest gap-check timestamp for the tenant (null when never checked). */
  mostRecentGapCheckAt(tenantId: number): Promise<Date | null>;
  /** Persist a fresh gap check; returns the new row id. */
  insertGapCheck(row: {
    tenantId: number;
    promptId: number;
    keyword: string;
    status: AuditKeywordRow["status"];
    citedDomains: AuditCitedDomain[];
    aioText: string | null;
    cost: number;
    dataSource: "live" | "cache";
    checkedAt: Date;
  }): Promise<number>;
  listBriefs(tenantId: number, limit: number): Promise<ContentBrief[]>;
  insertBrief(row: {
    tenantId: number;
    gapCheckId: number;
    competitorDomain: string;
    keyword: string;
    markdown: string;
  }): Promise<number>;
  getIntegration(
    tenantId: number,
    provider: Integration["provider"],
  ): Promise<Integration | null>;
}

export interface AuditApis {
  serp: typeof getSerpAiOverview;
  dataForSeoConfigured: () => boolean;
  readiness: typeof checkAiReadiness;
  llmsTxt: typeof buildLlmsTxtDeliverable;
  llm: typeof callLlm;
  llmConfigured: () => boolean;
  google: {
    token: typeof getGoogleTokenContext;
    gscQuery: typeof gscQuery;
    ga4RunReport: typeof ga4RunReport;
    gbpPerformance: typeof gbpPerformance;
    gscGenerativeAiQuery: typeof gscGenerativeAiQuery;
  };
}

export interface AuditDeps {
  store?: AuditStore;
  apis?: AuditApis;
  /** Passed through to the readiness + llms.txt probes (smokes stub this). */
  fetchImpl?: ReadinessFetcher;
  preloaded?: {
    tenant?: Tenant;
    latestScan?: Scan | null;
    /** Already-built llms.txt deliverable — avoids a second domain probe. */
    llmsTxt?: LlmsTxtDeliverable;
  };
}

// ─── Default (live) implementations ──────────────────────────────────────────

function drizzleAuditStore(): AuditStore {
  return {
    async getTenant(tenantId) {
      const row = await getDb().query.tenants.findFirst({
        where: eq(tenants.id, tenantId),
      });
      return row ?? null;
    },
    async listActivePrompts(tenantId) {
      return getDb()
        .select()
        .from(prompts)
        .where(and(eq(prompts.tenantId, tenantId), eq(prompts.active, true)))
        .orderBy(prompts.id);
    },
    async listBrands(tenantId) {
      return getDb()
        .select({ name: brands.name })
        .from(brands)
        .where(eq(brands.tenantId, tenantId));
    },
    async latestCompleteScan(tenantId) {
      return (await findLatestCompleteScan(tenantId)) ?? null;
    },
    async recentGapChecks(tenantId, since) {
      return getDb()
        .select()
        .from(citationGapChecks)
        .where(
          and(
            eq(citationGapChecks.tenantId, tenantId),
            gte(citationGapChecks.checkedAt, since),
          ),
        )
        .orderBy(desc(citationGapChecks.checkedAt));
    },
    async mostRecentGapCheckAt(tenantId) {
      const row = await getDb().query.citationGapChecks.findFirst({
        where: eq(citationGapChecks.tenantId, tenantId),
        orderBy: [desc(citationGapChecks.checkedAt)],
      });
      return row?.checkedAt ?? null;
    },
    async insertGapCheck(row) {
      const [inserted] = await getDb()
        .insert(citationGapChecks)
        .values(row)
        .$returningId();
      return inserted.id;
    },
    async listBriefs(tenantId, limit) {
      return getDb()
        .select()
        .from(contentBriefs)
        .where(eq(contentBriefs.tenantId, tenantId))
        .orderBy(desc(contentBriefs.createdAt))
        .limit(limit);
    },
    async insertBrief(row) {
      const [inserted] = await getDb()
        .insert(contentBriefs)
        .values({ ...row, status: "generated" })
        .$returningId();
      return inserted.id;
    },
    async getIntegration(tenantId, provider) {
      const row = await getDb().query.integrations.findFirst({
        where: and(
          eq(integrations.tenantId, tenantId),
          eq(integrations.provider, provider),
        ),
      });
      return row ?? null;
    },
  };
}

function liveAuditApis(): AuditApis {
  return {
    serp: getSerpAiOverview,
    dataForSeoConfigured: isDataForSeoConfigured,
    readiness: checkAiReadiness,
    llmsTxt: buildLlmsTxtDeliverable,
    llm: callLlm,
    llmConfigured: isLlmConfigured,
    google: {
      token: getGoogleTokenContext,
      gscQuery,
      ga4RunReport,
      gbpPerformance,
      gscGenerativeAiQuery,
    },
  };
}

// ─── Pure helpers (exported for smokes) ──────────────────────────────────────

const isGoogleOwned = (domain: string): boolean =>
  GOOGLE_OWNED.test(domain.toLowerCase().replace(/^www\./, ""));

function isClientOwned(domain: string, clientDomains: string[]): boolean {
  const t = domain.toLowerCase().replace(/^www\./, "");
  return clientDomains.some((d) => {
    const cd = normalizeDomain(d);
    return t === cd || t.endsWith(`.${cd}`) || cd.endsWith(`.${t}`);
  });
}

/** 0–100 AI visibility score over keywords WITH an AI answer (cited=1,
 * mentioned=0.5, absent=0); null when no AI answers exist for any keyword. */
export function scoreGapRows(rows: AuditKeywordRow[]): number | null {
  const withAio = rows.filter((r) => r.status !== "no_aio");
  if (withAio.length === 0) return null;
  const points = withAio.reduce(
    (sum, r) => sum + (r.status === "cited" ? 1 : r.status === "mentioned" ? 0.5 : 0),
    0,
  );
  return Math.round((100 * points) / withAio.length);
}

/** Competitor leaderboard: citation counts per domain, Google-owned and
 * client-owned domains excluded (same rule as the snapshot reveal). */
export function aggregateCompetitors(
  rows: AuditKeywordRow[],
  clientDomains: string[],
): { rows: InitialAuditPayload["competitorLeaderboard"]["rows"]; googleKeptCitations: boolean } {
  const counts = new Map<string, { count: number; urls: Set<string>; titles: Set<string> }>();
  let anyAio = false;
  let anyGoogleCitation = false;
  for (const row of rows) {
    if (row.status !== "no_aio") anyAio = true;
    for (const ref of row.citedDomains) {
      if (isGoogleOwned(ref.domain)) {
        anyGoogleCitation = true;
        continue;
      }
      if (isClientOwned(ref.domain, clientDomains)) continue;
      const entry = counts.get(ref.domain) ?? {
        count: 0,
        urls: new Set<string>(),
        titles: new Set<string>(),
      };
      entry.count++;
      entry.urls.add(ref.url);
      if (ref.title) entry.titles.add(ref.title);
      counts.set(ref.domain, entry);
    }
  }
  const leaderboard = [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 10)
    .map(([domain, meta]) => ({
      domain,
      citationCount: meta.count,
      uniqueUrls: meta.urls.size,
      sampleTitle: [...meta.titles][0] ?? "",
    }));
  // "Google kept every citation": AI answers existed, citations existed, but
  // none survived the Google-owned filter (local-market GBP story).
  const googleKeptCitations = anyAio && leaderboard.length === 0 && anyGoogleCitation;
  return { rows: leaderboard, googleKeptCitations };
}

/** Category label for the header; validates the stored category. */
export function categoryLabelFor(category: string | null): string {
  if (category && (BUSINESS_CATEGORIES as readonly string[]).includes(category)) {
    return BUSINESS_CATEGORY_LABELS[category as BusinessCategory];
  }
  return category || "Local business";
}

function validCategory(category: string | null): BusinessCategory {
  return category && (BUSINESS_CATEGORIES as readonly string[]).includes(category)
    ? (category as BusinessCategory)
    : "other";
}

// ─── Action plan (rule-based, pure) ──────────────────────────────────────────

export interface ActionPlanInput {
  readiness: AiReadiness | null;
  visibilityScore: number | null;
  /** Keywords where the client was absent or only mentioned. */
  gapKeywords: string[];
  googleKeptCitations: boolean;
  topCompetitor: string | null;
  llmsTxtStatus: string;
  firstParty: AuditFirstParty;
}

/**
 * Rule-based prioritized recommendations (5–8 items), derived only from the
 * findings in this audit. Ordering: high → medium → low.
 */
export function buildActionPlan(input: ActionPlanInput): AuditActionItem[] {
  const items: AuditActionItem[] = [];
  const r = input.readiness;

  if (r?.robotsTxt.status === "protected") {
    items.push({
      priority: "high",
      title: "Review WAF/bot-defense rules blocking AI crawlers",
      detail:
        "Your security layer blocked our read of the site (HTTP 401/403). The same layer may block AI crawlers like GPTBot and ClaudeBot — which means AI assistants can't cite what they can't see. Ask your web team to verify the bot-defense rules.",
    });
  } else if (r?.robotsTxt.status === "blocked") {
    items.push({
      priority: "high",
      title: "Unblock AI crawlers in robots.txt",
      detail: `Your robots.txt blocks ${r.robotsTxt.blockedBots.length} AI crawler${r.robotsTxt.blockedBots.length === 1 ? "" : "s"} (${r.robotsTxt.blockedBots.join(", ")}). Allowing them is a prerequisite for being cited in AI answers.`,
    });
  }

  if (r?.structuredData.status === "no_schema") {
    items.push({
      priority: "high",
      title: "Add LocalBusiness structured data",
      detail:
        "No JSON-LD structured data was found on your homepage. Adding LocalBusiness (or the right subtype) schema lets AI systems confirm what your business is and where it operates.",
    });
  } else if (r?.structuredData.status === "other_schema") {
    items.push({
      priority: "medium",
      title: "Declare your business type in structured data",
      detail:
        "Your homepage has JSON-LD but none of it declares a business type. Add LocalBusiness (or a subtype) markup so AI systems can classify you correctly.",
    });
  }

  if (input.visibilityScore !== null && input.visibilityScore < 50 && input.gapKeywords.length > 0) {
    const targets = input.gapKeywords.slice(0, 2);
    items.push({
      priority: "high",
      title: `Create content targeting ${targets.map((k) => `"${k}"`).join(" and ")}`,
      detail:
        "These buyer-intent queries trigger AI answers that don't include you. Publish pages that answer them directly — comparison frameworks, pricing explainers, and local proof points win citations.",
    });
  } else if (
    input.visibilityScore !== null &&
    input.visibilityScore < 80 &&
    input.gapKeywords.length > 0
  ) {
    const targets = input.gapKeywords.slice(0, 2);
    items.push({
      priority: "medium",
      title: `Close the remaining gaps on ${targets.map((k) => `"${k}"`).join(" and ")}`,
      detail:
        "You're cited on some AI answers but not these. Extend existing pages with direct answers, comparison tables, and local proof to take the remaining spots.",
    });
  }

  if (input.googleKeptCitations) {
    items.push({
      priority: "medium",
      title: "Google Business Profile optimization",
      detail:
        "AI answers in your market cite Google's own properties (Maps and Business Profiles) rather than business websites. Your Google Business Profile is the primary visibility layer here — categories, services, reviews, and photos all feed those answers.",
    });
  }

  if (input.topCompetitor) {
    items.push({
      priority: "medium",
      title: `Study the pages AI cites from ${input.topCompetitor}`,
      detail:
        "The content briefs in this audit break down why these pages win citations and how to out-structure them. Match their depth, then add what they lack — local detail, pricing clarity, and first-hand expertise.",
    });
  }

  if (input.llmsTxtStatus === "missing") {
    items.push({
      priority: "medium",
      title: "Install the attached llms.txt",
      detail:
        "We've created an llms.txt file that introduces your business to AI assistants (attached to your report email). Your web team places it at the root of your domain — a five-minute task and an easy early win few businesses have.",
    });
  }

  if (!input.firstParty.gsc.connected) {
    items.push({
      priority: "medium",
      title: "Connect Google Search Console",
      detail:
        "Search Console data shows which pages already earn AI-surface impressions and clicks — the fastest way to find pages one push away from regular citations.",
    });
  }
  if (!input.firstParty.ga4.connected) {
    items.push({
      priority: "low",
      title: "Connect Google Analytics 4",
      detail:
        "GA4 connects AI visibility to actual traffic, so the monthly report can show which AI-referred visitors convert.",
    });
  }
  if (!input.firstParty.gbp.connected) {
    items.push({
      priority: "low",
      title: "Connect Google Business Profile",
      detail:
        "GBP performance data (calls, direction requests, website clicks) closes the loop between AI visibility and real-world demand.",
    });
  }

  if (input.visibilityScore === null && input.gapKeywords.length === 0) {
    items.push({
      priority: "medium",
      title: "Publish AI-answer-ready content before competitors do",
      detail:
        "Google isn't showing AI answers for your key queries yet. First movers win — the businesses that get cited early tend to keep the spot.",
    });
  }

  // Pad to a useful plan (5–8 items) with evergreen plays that don't duplicate
  // a rule already fired above.
  const padding: AuditActionItem[] = [
    {
      priority: "low",
      title: "Refresh your highest-traffic pages quarterly",
      detail:
        "AI answers favor current, specific content. A quarterly refresh of your top pages (pricing, services, service-area detail) keeps them citation-worthy.",
    },
    {
      priority: "low",
      title: "Keep collecting Google reviews",
      detail:
        "Review volume and recency feed the local AI answers that mention businesses by name. A steady review cadence is a durable visibility moat.",
    },
    {
      priority: "low",
      title: "Re-baseline this audit quarterly",
      detail:
        "AI answers shift as models and markets move. Re-running this audit each quarter shows whether the fixes are winning citations back.",
    },
  ];
  const titles = new Set(items.map((i) => i.title));
  for (const p of padding) {
    if (items.length >= 5) break;
    if (!titles.has(p.title)) items.push(p);
  }

  const order = { high: 0, medium: 1, low: 2 } as const;
  return items.sort((a, b) => order[a.priority] - order[b.priority]).slice(0, 8);
}

// ─── Executive summary (template-based, pure) ────────────────────────────────

export interface ExecutiveSummaryInput {
  businessName: string;
  headlineScore: number | null;
  visibilityScore: number | null;
  summary: { cited: number; mentioned: number; absent: number; noAio: number; total: number };
  topCompetitor: string | null;
  topCompetitorCount: number;
  googleKeptCitations: boolean;
  readiness: AiReadiness | null;
  keywordsSource: "prompts" | "category_templates" | null;
}

/** 3–5 plain-spoken sentences computed from the audit findings. */
export function buildExecutiveSummary(input: ExecutiveSummaryInput): string {
  const sentences: string[] = [];

  // Sentence 1 — headline position.
  if (input.headlineScore !== null) {
    sentences.push(
      `${input.businessName} scores ${input.headlineScore}/100 on overall AI visibility in the latest completed scan.`,
    );
  } else {
    sentences.push(
      `This is the baseline AI visibility audit for ${input.businessName}; no completed scan was on file at generation time.`,
    );
  }

  // Sentence 2 — citation coverage across the checked queries.
  const s = input.summary;
  if (s.total > 0) {
    const withAio = s.total - s.noAio;
    if (withAio > 0) {
      const coverage = Math.round((100 * (s.cited + s.mentioned)) / withAio);
      const scope =
        input.keywordsSource === "category_templates"
          ? `${s.total} category-template buyer queries`
          : `${s.total} tracked buyer queries`;
      sentences.push(
        `Across ${scope}, Google's AI answers cited ${input.businessName} for ${s.cited} and mentioned it for ${s.mentioned} — ${coverage}% coverage where an AI answer exists.`,
      );
    } else {
      sentences.push(
        `None of the ${s.total} checked queries triggered an AI answer yet — the market is still open, and early movers tend to keep the citation spot.`,
      );
    }
  }

  // Sentence 3 — the competitive picture.
  if (input.topCompetitor) {
    sentences.push(
      `${input.topCompetitor} is the most-cited competitor in these answers, appearing ${input.topCompetitorCount} time${input.topCompetitorCount === 1 ? "" : "s"}.`,
    );
  } else if (input.googleKeptCitations) {
    sentences.push(
      `In this market, AI answers cite Google's own properties (Maps and Business Profiles) rather than business websites — so Google Business Profile optimization is the primary lever.`,
    );
  }

  // Sentence 4 — technical readiness failures, if any.
  const fails: string[] = [];
  if (input.readiness?.robotsTxt.status === "blocked") {
    fails.push(
      `robots.txt blocks ${input.readiness.robotsTxt.blockedBots.length} AI crawler${input.readiness.robotsTxt.blockedBots.length === 1 ? "" : "s"}`,
    );
  } else if (input.readiness?.robotsTxt.status === "protected") {
    fails.push("a bot-defense layer blocked our read of the site and may block AI crawlers");
  }
  if (input.readiness?.structuredData.status === "no_schema") {
    fails.push("the homepage has no structured business data");
  }
  if (fails.length > 0) {
    sentences.push(`On the technical side, ${fails.join("; ")}.`);
  }

  // Sentence 5 — pointer to the plan.
  sentences.push(`The action plan below prioritizes the fixes by impact.`);

  return sentences.slice(0, 5).join(" ");
}

// ─── Next steps (fixed copy) ─────────────────────────────────────────────────

export function buildNextSteps(): InitialAuditPayload["nextSteps"] {
  return {
    title: "What happens next",
    items: [
      "Results walkthrough — we schedule a 30-minute call to walk through this document, answer questions, and agree on the first moves.",
      "Install your llms.txt — the file attached to your report email goes live at your domain root; we'll confirm placement on the walkthrough.",
      "First content sprint — pick the highest-priority content brief and put it into production; we review the draft against the brief before it ships.",
    ],
    growthNote:
      "This audit is a one-time snapshot. The Growth plan ($1,000/mo) tracks these queries every month, monitors new AI answers in your market, and turns the action plan into a managed roadmap — so the gains you make here keep compounding.",
  };
}

// ─── Section: AI visibility (citation gap check) ─────────────────────────────

interface VisibilityResult {
  section: InitialAuditPayload["aiVisibility"];
  internal: InternalGapRow[];
  cost: number;
}

/**
 * Per-keyword AI Overview citation check. With prompts configured: reuse the
 * latest gap-check rows when they're fresh (<24h), otherwise run a fresh
 * sweep (persisted to citation_gap_checks, max AUDIT_MAX_KEYWORDS, cost-capped
 * at AUDIT_COST_CAP_USD). Without prompts: run the 5 category-template
 * queries ad hoc (not persisted — they have no prompts row).
 */
async function gatherAiVisibility(args: {
  tenant: Tenant;
  store: AuditStore;
  apis: AuditApis;
}): Promise<VisibilityResult> {
  const { tenant, store, apis } = args;
  const empty = {
    cited: 0,
    mentioned: 0,
    absent: 0,
    noAio: 0,
    total: 0,
  };
  const base: InitialAuditPayload["aiVisibility"] = {
    state: "unavailable",
    keywordsSource: null,
    score: null,
    rows: [],
    summary: empty,
    checkedAt: null,
  };

  const brandRows = await store.listBrands(tenant.id);
  const clientDomains = [tenant.websiteUrl].filter(Boolean);
  const clientNames = [
    tenant.name,
    ...brandRows.map((b) => b.name),
    ...clientDomains.map(normalizeDomain),
  ].filter(Boolean);

  const promptRows = await store.listActivePrompts(tenant.id);
  let cost = 0;

  const summarize = (rows: AuditKeywordRow[]) => ({
    cited: rows.filter((r) => r.status === "cited").length,
    mentioned: rows.filter((r) => r.status === "mentioned").length,
    absent: rows.filter((r) => r.status === "absent").length,
    noAio: rows.filter((r) => r.status === "no_aio").length,
    total: rows.length,
  });

  const finish = (
    internal: InternalGapRow[],
    keywordsSource: "prompts" | "category_templates",
    checkedAt: string,
    note?: string,
  ): VisibilityResult => {
    const rows: AuditKeywordRow[] = internal.map((r) => ({
      keyword: r.keyword,
      status: r.status,
      citedDomains: r.citedDomains,
    }));
    return {
      section: {
        state: "ok",
        note,
        keywordsSource,
        score: scoreGapRows(rows),
        rows,
        summary: summarize(rows),
        checkedAt,
      },
      internal,
      cost,
    };
  };

  /** Run one keyword through DataForSEO and classify it. Returns null on
   * per-keyword failure (logged, sweep continues). */
  /** Pre-call spend guard: skip when the next call could push spend past the
   * cap (estimate-based; actual spend is logged into meta.auditCost). */
  const capReached = () => cost + AUDIT_COST_ESTIMATE_PER_KEYWORD >= AUDIT_COST_CAP_USD;

  const checkKeyword = async (
    keyword: string,
    promptId: number | null,
  ): Promise<InternalGapRow | null> => {
    const cached = await apis.serp(keyword, 2840, "en", tenant.id);
    cost += cached.cost;
    const status = classifyGapStatus(cached.data, clientDomains, clientNames);
    let gapCheckId: number | null = null;
    if (promptId !== null) {
      try {
        gapCheckId = await store.insertGapCheck({
          tenantId: tenant.id,
          promptId,
          keyword,
          status,
          citedDomains: cached.data.references,
          aioText: cached.data.text,
          cost: cached.cost,
          dataSource: cached.dataSource,
          checkedAt: new Date(),
        });
      } catch (err) {
        // Persistence is best-effort — the audit row still renders.
        console.warn(`[audit-report] gap-check insert failed for "${keyword}":`, err);
      }
    }
    return {
      keyword,
      status,
      citedDomains: cached.data.references,
      gapCheckId,
      aioText: cached.data.text,
    };
  };

  if (promptRows.length > 0) {
    // Fresh enough? Reuse the latest sweep instead of spending again.
    const recentAt = await store.mostRecentGapCheckAt(tenant.id);
    const fresh =
      recentAt !== null &&
      Date.now() - recentAt.getTime() < GAP_CHECK_FRESH_HOURS * 60 * 60 * 1000;
    if (fresh && recentAt) {
      const since = new Date(recentAt.getTime() - 60 * 1000);
      const rows = await store.recentGapChecks(tenant.id, since);
      const byPrompt = new Map<number, CitationGapCheck>();
      for (const row of rows) {
        if (!byPrompt.has(row.promptId)) byPrompt.set(row.promptId, row);
      }
      const internal: InternalGapRow[] = [...byPrompt.values()].map((r) => ({
        keyword: r.keyword,
        status: r.status,
        citedDomains: r.citedDomains,
        gapCheckId: r.id,
        aioText: r.aioText ?? null,
      }));
      return finish(internal, "prompts", recentAt.toISOString());
    }

    if (!apis.dataForSeoConfigured()) {
      return {
        section: {
          ...base,
          state: "unavailable",
          note: "DataForSEO is not configured — the citation gap check could not run.",
        },
        internal: [],
        cost,
      };
    }

    // Fresh sweep, cost-capped.
    const toRun = promptRows.slice(0, AUDIT_MAX_KEYWORDS);
    const internal: InternalGapRow[] = [];
    let cappedNote: string | undefined;
    for (const prompt of toRun) {
      if (capReached()) {
        cappedNote = `DataForSEO spend cap ($${AUDIT_COST_CAP_USD.toFixed(2)}) reached — remaining keywords skipped.`;
        break;
      }
      try {
        const row = await checkKeyword(prompt.text, prompt.id);
        if (row) internal.push(row);
      } catch (err) {
        console.warn(`[audit-report] gap check failed for "${prompt.text}":`, err);
      }
    }
    if (internal.length === 0) {
      return {
        section: {
          ...base,
          state: "unavailable",
          note: "The citation gap check ran but every keyword lookup failed.",
        },
        internal: [],
        cost,
      };
    }
    return finish(internal, "prompts", new Date().toISOString(), cappedNote);
  }

  // No prompts configured → category-template fallback queries, run ad hoc.
  if (!apis.dataForSeoConfigured()) {
    return {
      section: {
        ...base,
        state: "no_keywords",
        note: "Keywords not configured — and the ad-hoc check could not run (DataForSEO is not configured).",
      },
      internal: [],
      cost,
    };
  }
  const templates = buildSnapshotQueries(validCategory(tenant.businessCategory)).slice(
    0,
    AUDIT_MAX_KEYWORDS,
  );
  const internal: InternalGapRow[] = [];
  for (const keyword of templates) {
    if (capReached()) break;
    try {
      const row = await checkKeyword(keyword, null);
      if (row) internal.push(row);
    } catch (err) {
      console.warn(`[audit-report] ad-hoc gap check failed for "${keyword}":`, err);
    }
  }
  if (internal.length === 0) {
    return {
      section: {
        ...base,
        state: "no_keywords",
        note: "Keywords not configured — the category-template fallback queries all failed.",
      },
      internal: [],
      cost,
    };
  }
  return finish(
    internal,
    "category_templates",
    new Date().toISOString(),
    "Keywords not configured — ran category-template queries ad hoc.",
  );
}

// ─── Section: content briefs ─────────────────────────────────────────────────

/** Markdown contains the mock-mode footer (services/llm.ts). */
const isMockBrief = (markdown: string): boolean => markdown.includes("mock mode");

async function gatherBriefs(args: {
  tenant: Tenant;
  store: AuditStore;
  apis: AuditApis;
  internal: InternalGapRow[];
}): Promise<InitialAuditPayload["contentBriefs"]> {
  const { tenant, store, apis, internal } = args;

  // Prefer briefs that already exist (generated in the portal).
  const existing = await store.listBriefs(tenant.id, 3).catch(() => [] as ContentBrief[]);
  if (existing.length > 0) {
    return {
      state: "ok",
      items: existing.map((b) => ({
        keyword: b.keyword,
        competitorDomain: b.competitorDomain,
        markdown: b.markdown,
        mock: isMockBrief(b.markdown),
      })),
    };
  }

  // Generate for the top gaps: absent first, then mentioned; each with a
  // non-Google, non-client competitor domain to brief against.
  const clientDomains = [tenant.websiteUrl].filter(Boolean);
  const candidates = internal
    .filter((r) => r.status === "absent" || r.status === "mentioned")
    .sort((a, b) => (a.status === b.status ? 0 : a.status === "absent" ? -1 : 1))
    .map((r) => ({
      row: r,
      competitor: r.citedDomains.find(
        (d) => !isGoogleOwned(d.domain) && !isClientOwned(d.domain, clientDomains),
      ),
    }))
    .filter((c): c is { row: InternalGapRow; competitor: AuditCitedDomain } => !!c.competitor)
    .slice(0, 3);

  if (candidates.length === 0) {
    return {
      state: "none",
      note: "No citation gaps with a competitor to brief against.",
      items: [],
    };
  }

  const categoryLabel = categoryLabelFor(tenant.businessCategory);
  const items: AuditBriefItem[] = [];
  for (const { row, competitor } of candidates) {
    try {
      const userPrompt = [
        `Client: ${tenant.name}`,
        `Industry: ${tenant.industry}`,
        `Business category: ${categoryLabel}`,
        `Website: ${tenant.websiteUrl}`,
        ``,
        `Target keyword / query: "${row.keyword}"`,
        `Competitor cited in AI Overview: ${competitor.domain}`,
        `Competitor page URL: ${competitor.url}`,
        `Competitor page title: ${competitor.title}`,
        `AI Overview text excerpt: ${row.aioText ?? "N/A"}`,
        ``,
        `Write a Markdown content brief with the following sections:`,
        `1. Why this page wins the citation (structure, comprehensiveness, format)`,
        `2. Gap analysis vs. the client's likely coverage`,
        `3. 4-7 concrete recommendations (comparison frameworks, scoring matrices, guides, case studies)`,
        `4. Suggested content titles (3-5)`,
      ].join("\n");
      const markdown = await apis.llm(
        [
          {
            role: "system",
            content:
              "You are an expert SEO content strategist. Write concise, actionable content briefs in Markdown.",
          },
          { role: "user", content: userPrompt },
        ],
        { temperature: 0.7, maxTokens: 2500 },
      );
      // Persist only when a citation_gap_checks row backs the brief (FK).
      if (row.gapCheckId !== null) {
        try {
          await store.insertBrief({
            tenantId: tenant.id,
            gapCheckId: row.gapCheckId,
            competitorDomain: competitor.domain,
            keyword: row.keyword,
            markdown,
          });
        } catch (err) {
          console.warn(`[audit-report] brief insert failed for "${row.keyword}":`, err);
        }
      }
      items.push({
        keyword: row.keyword,
        competitorDomain: competitor.domain,
        markdown,
        mock: !apis.llmConfigured() || isMockBrief(markdown),
      });
    } catch (err) {
      console.warn(`[audit-report] brief generation failed for "${row.keyword}":`, err);
    }
  }

  return items.length > 0
    ? { state: "ok", items }
    : { state: "none", note: "Brief generation failed for every gap.", items: [] };
}

// ─── Section: first-party data (GSC / GA4 / GBP / AI surfaces) ───────────────

const UNLOCKS = {
  gsc: "Connecting Google Search Console unlocks 28-day clicks, impressions, and your top pages in search — plus AI Overviews & AI Mode data.",
  ga4: "Connecting Google Analytics 4 unlocks 28-day sessions and top acquisition channels, tying AI visibility to real traffic.",
  gbp: "Connecting Google Business Profile unlocks calls, direction requests, and website clicks — the demand AI answers drive.",
  gscAiSurfaces: "Connecting Google Search Console unlocks AI Overviews & AI Mode clicks and impressions for your pages.",
} as const;

/** YYYY-MM-DD for n days ago. */
function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * One first-party block. When the integration isn't connected (or has no
 * selected resource) NO Google API call is made — the section returns
 * `{ connected: false, unlocks }` immediately.
 */
async function firstPartySection<T>(args: {
  tenantId: number;
  provider: "gsc" | "ga4" | "gbp";
  unlocks: string;
  store: AuditStore;
  apis: AuditApis;
  fetchData: (token: GoogleTokenContext, resource: string) => Promise<T>;
}): Promise<{ connected: boolean; unlocks: string; data?: T; note?: string }> {
  const { tenantId, provider, unlocks, store, apis } = args;
  const integration = await store.getIntegration(tenantId, provider);
  if (!integration || integration.status !== "connected") {
    return { connected: false, unlocks };
  }
  const resource = integration.externalAccountId;
  if (!resource) {
    return {
      connected: true,
      unlocks,
      note: "Connected, but no property/location selected — pick one in Settings → Integrations.",
    };
  }
  let token: GoogleTokenContext;
  try {
    token = await apis.google.token(tenantId, provider);
  } catch (err) {
    if (err instanceof GoogleNotConnectedError) {
      return { connected: false, unlocks, note: err.message };
    }
    console.warn(`[audit-report] ${provider} token failed:`, err);
    return { connected: true, unlocks, note: "Could not refresh the Google token — reconnect in Settings → Integrations." };
  }
  try {
    const data = await args.fetchData(token, resource);
    return { connected: true, unlocks, data };
  } catch (err) {
    if (err instanceof GoogleNotConnectedError) {
      return { connected: false, unlocks, note: err.message };
    }
    if (err instanceof GoogleApiError && (err.statusCode === 400 || err.statusCode === 403)) {
      return {
        connected: true,
        unlocks,
        note: "The connected property is no longer accessible — reconnect it in Settings → Integrations.",
      };
    }
    console.warn(`[audit-report] ${provider} data fetch failed:`, err);
    return { connected: true, unlocks, note: "The data fetch failed — it will retry on the next report run." };
  }
}

async function gatherFirstParty(args: {
  tenantId: number;
  store: AuditStore;
  apis: AuditApis;
}): Promise<AuditFirstParty> {
  const { tenantId, store, apis } = args;
  const startDate = isoDaysAgo(FIRST_PARTY_DAYS - 1);
  const endDate = isoDaysAgo(0);

  const gsc = (await firstPartySection({
    tenantId,
    provider: "gsc",
    unlocks: UNLOCKS.gsc,
    store,
    apis,
    fetchData: async (token, siteUrl) => {
      const [overallRows, pageRows] = await Promise.all([
        apis.google.gscQuery(token, siteUrl, startDate, endDate, []),
        apis.google.gscQuery(token, siteUrl, startDate, endDate, ["page"]),
      ]);
      const clicks = overallRows.reduce((s, r) => s + r.clicks, 0);
      const impressions = overallRows.reduce((s, r) => s + r.impressions, 0);
      return {
        clicks,
        impressions,
        ctr: impressions > 0 ? clicks / impressions : 0,
        topPages: pageRows
          .map((r) => ({ page: r.keys[0] ?? "", clicks: r.clicks, impressions: r.impressions }))
          .sort((a, b) => b.clicks - a.clicks)
          .slice(0, 10),
      };
    },
  })) as AuditFirstParty["gsc"];

  const ga4 = (await firstPartySection({
    tenantId,
    provider: "ga4",
    unlocks: UNLOCKS.ga4,
    store,
    apis,
    fetchData: async (token, propertyId) => {
      const [totals, channels] = await Promise.all([
        apis.google.ga4RunReport(token, propertyId, startDate, endDate, [], ["sessions"]),
        apis.google.ga4RunReport(
          token,
          propertyId,
          startDate,
          endDate,
          ["sessionDefaultChannelGroup"],
          ["sessions"],
        ),
      ]);
      return {
        sessions: totals.rows.reduce((s, r) => s + (r.metrics[0] ?? 0), 0),
        topChannels: channels.rows
          .map((r) => ({ channel: r.dimensions[0] ?? "(other)", sessions: r.metrics[0] ?? 0 }))
          .sort((a, b) => b.sessions - a.sessions)
          .slice(0, 8),
      };
    },
  })) as AuditFirstParty["ga4"];

  const gbp = (await firstPartySection({
    tenantId,
    provider: "gbp",
    unlocks: UNLOCKS.gbp,
    store,
    apis,
    fetchData: async (token, resource) => {
      // externalAccountId stores the "{account, location}" JSON (settings).
      const parsed = parseGbpResource(resource);
      if (!parsed) {
        throw new GoogleApiError("Stored GBP resource is invalid — reselect the location.", 400);
      }
      const series = await apis.google.gbpPerformance(token, parsed.location, startDate, endDate);
      const sum = (metric: string) =>
        series.find((s) => s.metric === metric)?.points.reduce((t, p) => t + p.value, 0) ?? 0;
      return {
        calls: sum("BUSINESS_CALL_CLICKS"),
        directionRequests: sum("BUSINESS_DIRECTION_REQUESTS"),
        websiteClicks: sum("WEBSITE_CLICKS"),
      };
    },
  })) as AuditFirstParty["gbp"];

  // AI Overviews & AI Mode ride on the GSC connection — skip entirely when
  // GSC isn't usable (no second token call, no API spend).
  let gscAiSurfaces: AuditFirstParty["gscAiSurfaces"] = {
    connected: false,
    unlocks: UNLOCKS.gscAiSurfaces,
  };
  if (gsc.connected && gsc.data) {
    gscAiSurfaces = (await firstPartySection({
      tenantId,
      provider: "gsc",
      unlocks: UNLOCKS.gscAiSurfaces,
      store,
      apis,
      fetchData: async (token, siteUrl) => {
        const aiStart = clampGenerativeAiStartDate(startDate);
        const [trendRows, pageRows, overallRows] = await Promise.all([
          apis.google.gscGenerativeAiQuery(token, siteUrl, aiStart, endDate, ["date"]),
          apis.google.gscGenerativeAiQuery(token, siteUrl, aiStart, endDate, ["page"], 10),
          apis.google.gscQuery(token, siteUrl, aiStart, endDate, []),
        ]);
        return {
          clicks: trendRows.reduce((s, r) => s + r.clicks, 0),
          impressions: trendRows.reduce((s, r) => s + r.impressions, 0),
          overallClicks: overallRows.reduce((s, r) => s + r.clicks, 0),
          overallImpressions: overallRows.reduce((s, r) => s + r.impressions, 0),
          topPages: pageRows
            .map((r) => ({ page: r.keys[0] ?? "", clicks: r.clicks, impressions: r.impressions }))
            .sort((a, b) => b.clicks - a.clicks)
            .slice(0, 10),
        };
      },
    })) as AuditFirstParty["gscAiSurfaces"];
  }

  return { gsc, ga4, gbp, gscAiSurfaces };
}

// ─── Orchestrator ────────────────────────────────────────────────────────────

const SECTIONS_TOTAL = 9; // aiVisibility, competitors, briefs, gsc, ga4, gbp, aiSurfaces, readiness, llmsTxt

function hasData<T>(s: { connected: boolean; data?: T }): boolean {
  return s.connected && s.data !== undefined;
}

/**
 * Assemble the complete Initial Audit document payload for a tenant.
 * NEVER throws — every section degrades to an explicit state.
 */
export async function assembleInitialAudit(
  tenantId: number,
  deps: AuditDeps = {},
): Promise<InitialAuditPayload> {
  const store = deps.store ?? drizzleAuditStore();
  const apis = deps.apis ?? liveAuditApis();
  const fetchImpl = deps.fetchImpl;

  const tenant = deps.preloaded?.tenant ?? (await store.getTenant(tenantId));
  if (!tenant) {
    throw new Error(`assembleInitialAudit: tenant ${tenantId} not found`);
  }

  const generatedAt = new Date().toISOString();
  const domain = domainFromWebsiteUrl(tenant.websiteUrl);
  const categoryLabel = categoryLabelFor(tenant.businessCategory);

  // Independent sections in parallel; each wrapped so one failure can't sink
  // the document.
  const safe = <T>(label: string, fallback: T, fn: () => Promise<T>): Promise<T> =>
    fn().catch((err) => {
      console.error(`[audit-report] section "${label}" failed:`, err);
      return fallback;
    });

  const latestScan = deps.preloaded && "latestScan" in deps.preloaded
    ? (deps.preloaded.latestScan ?? null)
    : await safe("scan", null, () => store.latestCompleteScan(tenantId));

  const visibility = await safe(
    "aiVisibility",
    {
      section: {
        state: "unavailable" as const,
        note: "The citation gap check failed unexpectedly.",
        keywordsSource: null,
        score: null,
        rows: [],
        summary: { cited: 0, mentioned: 0, absent: 0, noAio: 0, total: 0 },
        checkedAt: null,
      },
      internal: [] as InternalGapRow[],
      cost: 0,
    },
    () => gatherAiVisibility({ tenant, store, apis }),
  );

  const clientDomains = [tenant.websiteUrl].filter(Boolean);
  const competitorAgg = aggregateCompetitors(visibility.internal, clientDomains);

  const [briefs, firstParty, readiness, llmsTxt] = await Promise.all([
    safe<InitialAuditPayload["contentBriefs"]>(
      "contentBriefs",
      { state: "none", note: "Brief generation failed unexpectedly.", items: [] },
      () => gatherBriefs({ tenant, store, apis, internal: visibility.internal }),
    ),
    safe<AuditFirstParty>(
      "firstParty",
      {
        gsc: { connected: false, unlocks: UNLOCKS.gsc },
        ga4: { connected: false, unlocks: UNLOCKS.ga4 },
        gbp: { connected: false, unlocks: UNLOCKS.gbp },
        gscAiSurfaces: { connected: false, unlocks: UNLOCKS.gscAiSurfaces },
      },
      () => gatherFirstParty({ tenantId, store, apis }),
    ),
    safe<InitialAuditPayload["readiness"]>(
      "readiness",
      { state: "unavailable", readiness: null },
      async (): Promise<InitialAuditPayload["readiness"]> => {
        if (!domain) return { state: "unavailable", readiness: null };
        const r = await apis.readiness(domain, fetchImpl ? { fetchImpl } : {});
        return { state: "ok", readiness: r };
      },
    ),
    safe<LlmsTxtDeliverable>(
      "llmsTxt",
      { content: null, currentStatus: "unknown", note: "generator failed — HQ must create the llms.txt manually" },
      () =>
        deps.preloaded?.llmsTxt
          ? Promise.resolve(deps.preloaded.llmsTxt)
          : apis.llmsTxt(tenant as LlmsTxtTenant, fetchImpl ? { fetchImpl } : {}),
    ),
  ]);

  const topCompetitor = competitorAgg.rows[0] ?? null;
  const visibilityScore = visibility.section.score;
  const gapKeywords = visibility.internal
    .filter((r) => r.status === "absent" || r.status === "mentioned")
    .map((r) => r.keyword);

  const actionPlan = buildActionPlan({
    readiness: readiness.readiness,
    visibilityScore,
    gapKeywords,
    googleKeptCitations: competitorAgg.googleKeptCitations,
    topCompetitor: topCompetitor?.domain ?? null,
    llmsTxtStatus: llmsTxt.currentStatus,
    firstParty,
  });

  const executiveSummary = buildExecutiveSummary({
    businessName: tenant.name,
    headlineScore: latestScan?.metrics?.score ?? null,
    visibilityScore,
    summary: visibility.section.summary,
    topCompetitor: topCompetitor?.domain ?? null,
    topCompetitorCount: topCompetitor?.citationCount ?? 0,
    googleKeptCitations: competitorAgg.googleKeptCitations,
    readiness: readiness.readiness,
    keywordsSource: visibility.section.keywordsSource,
  });

  const sectionsWithData =
    (visibility.section.state === "ok" ? 1 : 0) +
    (competitorAgg.rows.length > 0 ? 1 : 0) +
    (briefs.state === "ok" ? 1 : 0) +
    (hasData(firstParty.gsc) ? 1 : 0) +
    (hasData(firstParty.ga4) ? 1 : 0) +
    (hasData(firstParty.gbp) ? 1 : 0) +
    (hasData(firstParty.gscAiSurfaces) ? 1 : 0) +
    (readiness.state === "ok" ? 1 : 0) +
    (llmsTxt.content !== null ? 1 : 0);

  return {
    header: {
      businessName: tenant.name,
      domain,
      categoryLabel,
      generatedAt,
      headlineScore: latestScan?.metrics?.score ?? null,
    },
    executiveSummary,
    aiVisibility: visibility.section,
    competitorLeaderboard: {
      state: competitorAgg.rows.length > 0 ? "ok" : "no_data",
      googleKeptCitations: competitorAgg.googleKeptCitations,
      rows: competitorAgg.rows,
    },
    contentBriefs: briefs,
    firstParty,
    readiness,
    llmsTxt: {
      content: llmsTxt.content,
      currentStatus: llmsTxt.currentStatus,
      note: llmsTxt.note,
    },
    actionPlan,
    nextSteps: buildNextSteps(),
    meta: {
      auditCost: Number(visibility.cost.toFixed(4)),
      sectionsWithData,
      sectionsTotal: SECTIONS_TOTAL,
    },
  };
}
