import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  citations,
  sources,
  prompts,
  citationGapChecks,
  contentBriefs,
  actions,
  brands,
} from "@db/schema";
import { createRouter, authedQuery } from "./middleware";
import { getDb } from "./queries/connection";
import { findLatestCompleteScan } from "./queries/tenancy";
import { requireTenant } from "./tenant";
import { ENGINE_LABELS, citationStrengthLabel, type EngineId } from "./labels";
import { getSerpAiOverview, isDataForSeoConfigured } from "./services/dataforseo";
import { callLlm } from "./services/llm";

/**
 * Citation strength by source type (citations.md §S4 / sample report §05) —
 * methodology v1.2 fixture; recomputed from live citation data post-MVP.
 */
const STRENGTH_BY_TYPE = [
  { type: "directory", label: "Directories", score: 42 },
  { type: "article", label: "Articles", score: 55 },
  { type: "listing", label: "Listings", score: 70 },
  { type: "reviews", label: "Reviews", score: 68 },
  { type: "knowledge", label: "Knowledge", score: 80 },
] as const;

const TYPE_LABELS: Record<string, string> = {
  directory: "Directory",
  article: "Article",
  listing: "Listing",
  reviews: "Reviews",
  knowledge: "Knowledge",
};

// ─── helpers ─────────────────────────────────────────────────────────────────

export function normalizeDomain(url: string): string {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname.replace(/^www\./, "");
  } catch {
    return url.toLowerCase().replace(/^www\./, "");
  }
}

export function isClientDomain(target: string, clientDomains: string[]): boolean {
  const t = normalizeDomain(target);
  return clientDomains.some((d) => {
    const cd = normalizeDomain(d);
    return t === cd || t.endsWith(`.${cd}`) || cd.endsWith(`.${t}`);
  });
}

export function isClientMentioned(text: string | null, clientNames: string[]): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return clientNames.some((n) => lower.includes(n.toLowerCase()));
}

/**
 * Classify one AI Overview result for the gap check (exported for the
 * Initial Audit assembly service — single source of truth for statuses).
 */
export function classifyGapStatus(
  aio: { text: string | null; references: { domain: string }[] },
  clientDomains: string[],
  clientNames: string[],
): (typeof citationGapChecks.$inferSelect)["status"] {
  const hasAio = aio.text !== null || aio.references.length > 0;
  if (!hasAio) return "no_aio";
  if (aio.references.some((r) => isClientDomain(r.domain, clientDomains))) return "cited";
  if (isClientMentioned(aio.text, clientNames)) return "mentioned";
  return "absent";
}

// ─── router ──────────────────────────────────────────────────────────────────

export const citationsRouter = createRouter({
  /** Source gap table (citations.md §S3). */
  sources: authedQuery
    .input(
      z
        .object({ status: z.enum(["present", "missing"]).optional() })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const rows = await getDb()
        .select()
        .from(sources)
        .where(
          and(
            eq(sources.tenantId, tenantId),
            input?.status ? eq(sources.status, input.status) : undefined,
          ),
        )
        .orderBy(sources.id);
      return rows.map((s) => ({ ...s, typeLabel: TYPE_LABELS[s.type] ?? s.type }));
    }),

  /** Summary strip: strength, presence counts, high-authority gaps (§S2). */
  summary: authedQuery.query(async ({ ctx }) => {
    const { tenantId } = await requireTenant(ctx.user.id);
    const db = getDb();
    const rows = await db
      .select()
      .from(sources)
      .where(eq(sources.tenantId, tenantId));
    const scan = await findLatestCompleteScan(tenantId);
    const subScore = scan?.metrics?.citationStrength ?? 0;
    const present = rows.filter((r) => r.status === "present").length;
    const highAuthorityGaps = rows.filter(
      (r) => r.status === "missing" && r.authority === "high",
    ).length;
    return {
      citationStrength: { label: citationStrengthLabel(subScore), subScore },
      sourcesPresent: present,
      sourcesTotal: rows.length,
      presentDelta: 1, // vs. last scan (seeded fixture: "+1 vs. last scan")
      highAuthorityGaps,
    };
  }),

  /** Citation strength by source type bars (§S4). */
  strengthByType: authedQuery.query(async ({ ctx }) => {
    await requireTenant(ctx.user.id);
    return {
      rows: STRENGTH_BY_TYPE,
      footnote:
        "Directories drag the composite — 2 of 4 high-authority directories are missing.",
    };
  }),

  /** Citation pickup feed (citations.md §S5). */
  pickupFeed: authedQuery
    .input(z.object({ limit: z.number().int().min(1).max(20).default(6) }).optional())
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const rows = await getDb()
        .select({
          id: citations.id,
          createdAt: citations.createdAt,
          engine: citations.engine,
          citedUrl: citations.citedUrl,
          note: citations.note,
          sourceName: sources.name,
        })
        .from(citations)
        .innerJoin(sources, eq(citations.sourceId, sources.id))
        .where(eq(citations.tenantId, tenantId))
        .orderBy(desc(citations.createdAt))
        .limit(input?.limit ?? 6);
      return rows.map((r) => ({
        id: r.id,
        date: r.createdAt,
        engine: r.engine,
        engineLabel: ENGINE_LABELS[r.engine as EngineId] ?? r.engine,
        sourceName: r.sourceName,
        citedUrl: r.citedUrl,
        text:
          r.note ??
          `${ENGINE_LABELS[r.engine as EngineId] ?? r.engine} cited your ${r.sourceName}`,
        isWarning: r.note?.includes("incorrect") ?? false,
      }));
    }),

  /** Source detail drawer (citations.md §S3 row click). */
  sourceDetail: authedQuery
    .input(z.object({ sourceId: z.number().int().positive() }))
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const db = getDb();
      const source = await db.query.sources.findFirst({
        where: and(eq(sources.id, input.sourceId), eq(sources.tenantId, tenantId)),
      });
      if (!source) return null;
      const instances = await db
        .select()
        .from(citations)
        .where(
          and(eq(citations.tenantId, tenantId), eq(citations.sourceId, source.id)),
        )
        .orderBy(desc(citations.createdAt));
      return { source, instances };
    }),

  // ════════════════════════════════════════════════════════════════════════════
  //  Citation Gaps & Content Briefs
  // ════════════════════════════════════════════════════════════════════════════

  /** Run a gap-check sweep across tracked prompts (max 20 per run). */
  runGapCheck: authedQuery
    .input(
      z
        .object({
          promptIds: z.array(z.number().int().positive()).optional(),
        })
        .optional(),
    )
    .mutation(async ({ ctx, input }) => {
      const { tenantId, tenant } = await requireTenant(ctx.user.id);
      const db = getDb();

      if (!isDataForSeoConfigured()) {
        throw new Error("DataForSEO is not configured");
      }

      // Resolve prompt set
      const promptRows = await db
        .select()
        .from(prompts)
        .where(
          and(
            eq(prompts.tenantId, tenantId),
            eq(prompts.active, true),
            input?.promptIds?.length ? inArray(prompts.id, input.promptIds) : undefined,
          ),
        )
        .orderBy(prompts.id);

      const maxPrompts = 20;
      const toRun = promptRows.slice(0, maxPrompts);
      const capped = promptRows.length > maxPrompts;

      // Client identity for matching
      const clientDomains = [tenant.websiteUrl].filter(Boolean);
      const brandRows = await db
        .select()
        .from(brands)
        .where(eq(brands.tenantId, tenantId));
      const clientNames = [
        tenant.name,
        ...brandRows.map((b) => b.name),
        ...clientDomains.map(normalizeDomain),
      ].filter(Boolean);

      let totalCost = 0;
      let liveCount = 0;
      let cacheCount = 0;
      const results: { promptId: number; keyword: string; status: string; cost: number; dataSource: string }[] = [];

      for (const prompt of toRun) {
        const keyword = prompt.text;
        try {
          const cached = await getSerpAiOverview(keyword, 2840, "en", tenantId);
          totalCost += cached.cost;
          if (cached.dataSource === "live") liveCount++;
          else cacheCount++;

          const status = classifyGapStatus(cached.data, clientDomains, clientNames);

          await db.insert(citationGapChecks).values({
            tenantId,
            promptId: prompt.id,
            keyword,
            status,
            citedDomains: cached.data.references,
            aioText: cached.data.text,
            cost: cached.cost,
            dataSource: cached.dataSource,
            checkedAt: new Date(),
          });

          results.push({ promptId: prompt.id, keyword, status, cost: cached.cost, dataSource: cached.dataSource });
        } catch (err) {
          // Log failure but continue with other prompts
          const message = err instanceof Error ? err.message : String(err);
          results.push({ promptId: prompt.id, keyword, status: `error: ${message}`, cost: 0, dataSource: "live" });
        }
      }

      return {
        runCount: toRun.length,
        capped,
        totalCost: Number(totalCost.toFixed(4)),
        liveCount,
        cacheCount,
        results,
      };
    }),

  /** Latest gap-check status per prompt with competitor aggregation. */
  gapList: authedQuery
    .input(z.object({ days: z.number().int().min(1).max(365).default(30) }).optional())
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const db = getDb();
      const since = new Date(Date.now() - (input?.days ?? 30) * 24 * 60 * 60 * 1000);

      // Latest check per prompt
      const latestChecks = await db
        .select()
        .from(citationGapChecks)
        .where(
          and(
            eq(citationGapChecks.tenantId, tenantId),
            gte(citationGapChecks.checkedAt, since),
          ),
        )
        .orderBy(desc(citationGapChecks.checkedAt));

      // Deduplicate to latest per prompt
      const byPrompt = new Map<number, typeof latestChecks[number]>();
      for (const row of latestChecks) {
        if (!byPrompt.has(row.promptId)) byPrompt.set(row.promptId, row);
      }
      const rows = Array.from(byPrompt.values());

      // Competitor aggregation: count how many times each domain was cited
      const domainCounts = new Map<string, number>();
      for (const row of rows) {
        for (const ref of row.citedDomains) {
          domainCounts.set(ref.domain, (domainCounts.get(ref.domain) ?? 0) + 1);
        }
      }
      const topCompetitors = Array.from(domainCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([domain, count]) => ({ domain, count }));

      return {
        rows: rows.map((r) => ({
          id: r.id,
          promptId: r.promptId,
          keyword: r.keyword,
          status: r.status,
          citedDomains: r.citedDomains,
          checkedAt: r.checkedAt,
          dataSource: r.dataSource,
          cost: r.cost,
        })),
        summary: {
          cited: rows.filter((r) => r.status === "cited").length,
          mentioned: rows.filter((r) => r.status === "mentioned").length,
          absent: rows.filter((r) => r.status === "absent").length,
          noAio: rows.filter((r) => r.status === "no_aio").length,
          total: rows.length,
        },
        topCompetitors,
      };
    }),

  /** Domains ranked by citation frequency across all gap checks. */
  citationLeaderboard: authedQuery
    .input(z.object({ days: z.number().int().min(1).max(365).default(30) }).optional())
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const db = getDb();
      const since = new Date(Date.now() - (input?.days ?? 30) * 24 * 60 * 60 * 1000);

      const rows = await db
        .select()
        .from(citationGapChecks)
        .where(
          and(
            eq(citationGapChecks.tenantId, tenantId),
            gte(citationGapChecks.checkedAt, since),
          ),
        );

      const domainCounts = new Map<
        string,
        { count: number; urls: Set<string>; titles: Set<string> }
      >();
      for (const row of rows) {
        for (const ref of row.citedDomains) {
          const existing = domainCounts.get(ref.domain);
          if (existing) {
            existing.count++;
            existing.urls.add(ref.url);
            existing.titles.add(ref.title);
          } else {
            domainCounts.set(ref.domain, {
              count: 1,
              urls: new Set([ref.url]),
              titles: new Set([ref.title]),
            });
          }
        }
      }

      const leaderboard = Array.from(domainCounts.entries())
        .sort((a, b) => b[1].count - a[1].count)
        .map(([domain, meta]) => ({
          domain,
          citationCount: meta.count,
          uniqueUrls: meta.urls.size,
          sampleTitle: Array.from(meta.titles)[0] ?? "",
        }));

      return { leaderboard };
    }),

  /** Generate an AI content brief for a specific competitor gap. */
  generateBrief: authedQuery
    .input(
      z.object({
        gapCheckId: z.number().int().positive(),
        competitorDomain: z.string().min(1).max(255),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { tenantId, tenant } = await requireTenant(ctx.user.id);
      const db = getDb();

      const gapCheck = await db.query.citationGapChecks.findFirst({
        where: and(
          eq(citationGapChecks.id, input.gapCheckId),
          eq(citationGapChecks.tenantId, tenantId),
        ),
      });
      if (!gapCheck) {
        throw new Error("Gap check not found");
      }

      const competitorRef = gapCheck.citedDomains.find(
        (d) => normalizeDomain(d.domain) === normalizeDomain(input.competitorDomain),
      );
      const competitorUrl = competitorRef?.url ?? `https://${input.competitorDomain}`;
      const competitorTitle = competitorRef?.title ?? "";

      const systemPrompt =
        "You are an expert SEO content strategist. Write concise, actionable content briefs in Markdown.";
      const userPrompt = [
        `Client: ${tenant.name}`,
        `Industry: ${tenant.industry}`,
        `Business category: ${tenant.businessCategory ?? "N/A"}`,
        `Website: ${tenant.websiteUrl}`,
        ``,
        `Target keyword / query: "${gapCheck.keyword}"`,
        `Competitor cited in AI Overview: ${input.competitorDomain}`,
        `Competitor page URL: ${competitorUrl}`,
        `Competitor page title: ${competitorTitle}`,
        `AI Overview text excerpt: ${gapCheck.aioText ?? "N/A"}`,
        ``,
        `Write a Markdown content brief with the following sections:`,
        `1. Why this page wins the citation (structure, comprehensiveness, format)`,
        `2. Gap analysis vs. the client's likely coverage`,
        `3. 4-7 concrete recommendations (comparison frameworks, scoring matrices, guides, case studies)`,
        `4. Suggested content titles (3-5)`,
      ].join("\n");

      const markdown = await callLlm(
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        { temperature: 0.7, maxTokens: 2500 },
      );

      const [inserted] = await db
        .insert(contentBriefs)
        .values({
          tenantId,
          gapCheckId: gapCheck.id,
          competitorDomain: input.competitorDomain,
          keyword: gapCheck.keyword,
          markdown,
          status: "generated",
        })
        .$returningId();

      return { briefId: inserted.id, markdown };
    }),

  /** Mark a brief as saved and create a linked action-plan item. */
  saveBriefToActionPlan: authedQuery
    .input(z.object({ briefId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const db = getDb();

      const brief = await db.query.contentBriefs.findFirst({
        where: and(eq(contentBriefs.id, input.briefId), eq(contentBriefs.tenantId, tenantId)),
      });
      if (!brief) {
        throw new Error("Brief not found");
      }

      await db
        .update(contentBriefs)
        .set({ status: "saved_to_plan" })
        .where(and(eq(contentBriefs.id, brief.id), eq(contentBriefs.tenantId, tenantId)));

      // Create an action item linking the brief
      const [actionInserted] = await db
        .insert(actions)
        .values({
          tenantId,
          kind: "roadmap",
          title: `Close citation gap: ${brief.keyword}`,
          description: brief.markdown,
          impact: "high",
          effort: "medium",
          targetComponent: "content_brief",
          triggeredBy: `citation-gap-brief-${brief.id}`,
          status: "suggested",
          sortOrder: 0,
        })
        .$returningId();

      return { actionId: actionInserted.id };
    }),
});
