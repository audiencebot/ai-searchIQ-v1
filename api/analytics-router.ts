import { and, count, desc, eq, gt, gte, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { crawlerVisits, integrationCache, integrations } from "@db/schema";
import type { BotClass } from "@db/schema";
import { createRouter, authedQuery } from "./middleware";
import { getDb } from "./queries/connection";
import { hashParams } from "./services/dataforseo";
import {
  GSC_GENERATIVE_AI_SINCE,
  GoogleApiError,
  GoogleNotConnectedError,
  clampGenerativeAiStartDate,
  getGoogleTokenContext,
  gscGenerativeAiQuery,
  gscQuery,
} from "./services/google";
import { requireTenant } from "./tenant";

/**
 * AI Channel Analytics read API (PRD §4.7) — tenant-scoped views over
 * crawler_visits. Every procedure resolves the caller's tenant via
 * requireTenant; every number is drillable to raw rows via aiChannelVisits.
 */

const DAYS = 24 * 60 * 60 * 1000;

const BOT_CLASSES = ["training_crawl", "citation_fetch", "referral_visit"] as const;
const botClassEnum = z.enum(BOT_CLASSES);
const daysInput = z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30);

interface ClassTotals {
  training_crawl: number;
  citation_fetch: number;
  referral_visit: number;
}

function emptyTotals(): ClassTotals {
  return { training_crawl: 0, citation_fetch: 0, referral_visit: 0 };
}

async function totalsByClass(
  tenantId: number,
  from: Date,
  to: Date,
): Promise<ClassTotals> {
  const rows = await getDb()
    .select({ botClass: crawlerVisits.botClass, value: count() })
    .from(crawlerVisits)
    .where(
      and(
        eq(crawlerVisits.tenantId, tenantId),
        gte(crawlerVisits.visitedAt, from),
        lt(crawlerVisits.visitedAt, to),
      ),
    )
    .groupBy(crawlerVisits.botClass);
  const totals = emptyTotals();
  for (const r of rows) totals[r.botClass as BotClass] = r.value;
  return totals;
}

/** % change vs prior period; null when the prior period had no data. */
function trendPct(cur: number, prev: number): number | null {
  if (prev === 0) return null;
  return Math.round(((cur - prev) / prev) * 1000) / 10;
}

// ─── GSC generativeAi (AI Overviews & AI Mode) ──────────────────────────────

const GSC_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface AiSurfaceBreakdownRow {
  clicks: number;
  impressions: number;
  ctr: number;
}

interface GscAiSurfacesPayload {
  available: boolean;
  /** Present when available=false (not_connected / disconnected / inaccessible). */
  reason?: string;
  since: string;
  days: number;
  startDate: string;
  endDate: string;
  trend: ({ date: string } & AiSurfaceBreakdownRow)[];
  topPages: ({ page: string } & AiSurfaceBreakdownRow)[];
  byCountry: ({ country: string } & AiSurfaceBreakdownRow)[];
  byDevice: ({ device: string } & AiSurfaceBreakdownRow)[];
  totals: AiSurfaceBreakdownRow;
  /** Overall-scope totals for the same period (AI share denominator). */
  overall: { clicks: number; impressions: number };
}

function emptyGscAiSurfaces(
  days: number,
  startDate: string,
  endDate: string,
): GscAiSurfacesPayload {
  return {
    available: true,
    since: GSC_GENERATIVE_AI_SINCE,
    days,
    startDate,
    endDate,
    trend: [],
    topPages: [],
    byCountry: [],
    byDevice: [],
    totals: { clicks: 0, impressions: 0, ctr: 0 },
    overall: { clicks: 0, impressions: 0 },
  };
}

/** integration_cache read (provider 'gsc', 24h TTL) — mirrors the pagespeed/dataforseo pattern. */
async function readGscAiCache(
  tenantId: number,
  paramsHashValue: string,
): Promise<GscAiSurfacesPayload | null> {
  try {
    const row = await getDb().query.integrationCache.findFirst({
      where: and(
        eq(integrationCache.tenantId, tenantId),
        eq(integrationCache.provider, "gsc"),
        eq(integrationCache.endpoint, "gscAiSurfaces"),
        eq(integrationCache.paramsHash, paramsHashValue),
        gt(integrationCache.expiresAt, new Date()),
      ),
    });
    if (!row) return null;
    return (row.payload as { data?: GscAiSurfacesPayload }).data ?? null;
  } catch {
    return null; // cache unavailable — fall through to a live call
  }
}

async function writeGscAiCache(
  tenantId: number,
  paramsHashValue: string,
  data: GscAiSurfacesPayload,
): Promise<void> {
  try {
    const now = new Date();
    // Google APIs are free — record cost 0 to keep the neighbor meta convention.
    const payload = { data, meta: { cost: 0, fetchedAt: now.toISOString() } };
    await getDb()
      .insert(integrationCache)
      .values({
        tenantId,
        provider: "gsc",
        endpoint: "gscAiSurfaces",
        paramsHash: paramsHashValue,
        payload,
        fetchedAt: now,
        expiresAt: new Date(now.getTime() + GSC_CACHE_TTL_MS),
      })
      .onDuplicateKeyUpdate({
        set: {
          payload,
          fetchedAt: now,
          expiresAt: new Date(now.getTime() + GSC_CACHE_TTL_MS),
        },
      });
  } catch {
    // Non-fatal: the live result is still returned, just not cached.
  }
}

export const analyticsRouter = createRouter({
  /**
   * Headline KPIs: totals by bot class for the window + trend vs the prior
   * equal-length window, top bots, and verified share. Unverified
   * (spoofed-UA) visits are reported separately, per PRD requirement 1.
   */
  aiChannelSummary: authedQuery
    .input(z.object({ days: daysInput }).optional())
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const days = input?.days ?? 30;
      const now = new Date();
      const from = new Date(now.getTime() - days * DAYS);
      const priorFrom = new Date(now.getTime() - 2 * days * DAYS);

      const [current, prior, verifiedRows, topBotRows] = await Promise.all([
        totalsByClass(tenantId, from, now),
        totalsByClass(tenantId, priorFrom, from),
        getDb()
          .select({ botClass: crawlerVisits.botClass, value: count() })
          .from(crawlerVisits)
          .where(
            and(
              eq(crawlerVisits.tenantId, tenantId),
              gte(crawlerVisits.visitedAt, from),
              eq(crawlerVisits.verified, true),
            ),
          )
          .groupBy(crawlerVisits.botClass),
        getDb()
          .select({ botName: crawlerVisits.botName, botClass: crawlerVisits.botClass, value: count() })
          .from(crawlerVisits)
          .where(
            and(eq(crawlerVisits.tenantId, tenantId), gte(crawlerVisits.visitedAt, from)),
          )
          .groupBy(crawlerVisits.botName, crawlerVisits.botClass)
          .orderBy(desc(count()))
          .limit(8),
      ]);

      const verified = emptyTotals();
      for (const r of verifiedRows) verified[r.botClass as BotClass] = r.value;

      const sum = (t: ClassTotals) =>
        t.training_crawl + t.citation_fetch + t.referral_visit;
      const totalAll = sum(current);
      const totalVerified = sum(verified);

      return {
        days,
        totals: current,
        trend: {
          training_crawl: trendPct(current.training_crawl, prior.training_crawl),
          citation_fetch: trendPct(current.citation_fetch, prior.citation_fetch),
          referral_visit: trendPct(current.referral_visit, prior.referral_visit),
        },
        verified: {
          totals: verified,
          pct: totalAll > 0 ? Math.round((totalVerified / totalAll) * 1000) / 10 : null,
        },
        topBots: topBotRows.map((r) => ({
          botName: r.botName ?? "(AI referral)",
          botClass: r.botClass,
          count: r.value,
        })),
        total: totalAll,
      };
    }),

  /** Daily counts by class for the stacked-area timeseries chart. */
  aiChannelTimeseries: authedQuery
    .input(z.object({ days: daysInput }).optional())
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const days = input?.days ?? 30;
      const from = new Date(Date.now() - days * DAYS);

      // Alias inline + GROUP BY the alias — TiDB/MySQL run
      // only_full_group_by, and a textually different DATE_FORMAT(...)
      // expression in GROUP BY trips it.
      const rows = await getDb()
        .select({
          day: sql<string>`DATE_FORMAT(${crawlerVisits.visitedAt}, '%Y-%m-%d') AS day`,
          botClass: crawlerVisits.botClass,
          value: count(),
        })
        .from(crawlerVisits)
        .where(
          and(eq(crawlerVisits.tenantId, tenantId), gte(crawlerVisits.visitedAt, from)),
        )
        .groupBy(sql`day`, crawlerVisits.botClass)
        .orderBy(sql`day`);

      const byDay = new Map<string, ClassTotals & { date: string }>();
      for (const r of rows) {
        const entry = byDay.get(r.day) ?? { date: r.day, ...emptyTotals() };
        entry[r.botClass as BotClass] = r.value;
        byDay.set(r.day, entry);
      }
      return { days, points: [...byDay.values()] };
    }),

  /** Most-crawled / most-fetched paths (citation-fetch map + top pages). */
  aiChannelTopPages: authedQuery
    .input(
      z
        .object({
          days: daysInput,
          botClass: botClassEnum.optional(),
          limit: z.number().int().min(1).max(50).default(10),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const days = input?.days ?? 30;
      const from = new Date(Date.now() - days * DAYS);
      const rows = await getDb()
        .select({
          path: crawlerVisits.path,
          value: count(),
          lastVisitedAt: sql<Date>`MAX(${crawlerVisits.visitedAt})`,
        })
        .from(crawlerVisits)
        .where(
          and(
            eq(crawlerVisits.tenantId, tenantId),
            gte(crawlerVisits.visitedAt, from),
            input?.botClass ? eq(crawlerVisits.botClass, input.botClass) : undefined,
          ),
        )
        .groupBy(crawlerVisits.path)
        .orderBy(desc(count()))
        .limit(input?.limit ?? 10);
      return rows.map((r) => ({
        path: r.path,
        count: r.value,
        lastVisitedAt: r.lastVisitedAt,
      }));
    }),

  /**
   * Drillable paginated raw rows (every-number-is-drillable rule): KPI cards
   * and chart segments link here with a bot-class filter.
   */
  aiChannelVisits: authedQuery
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(5).max(100).default(20),
        botClass: botClassEnum.optional(),
        days: daysInput,
      }),
    )
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const from = new Date(Date.now() - input.days * DAYS);
      const where = and(
        eq(crawlerVisits.tenantId, tenantId),
        gte(crawlerVisits.visitedAt, from),
        input.botClass ? eq(crawlerVisits.botClass, input.botClass) : undefined,
      );
      const db = getDb();
      const [totalRow] = await db.select({ value: count() }).from(crawlerVisits).where(where);
      const rows = await db
        .select()
        .from(crawlerVisits)
        .where(where)
        .orderBy(desc(crawlerVisits.visitedAt), desc(crawlerVisits.id))
        .limit(input.pageSize)
        .offset((input.page - 1) * input.pageSize);
      const total = totalRow?.value ?? 0;
      return {
        rows,
        total,
        page: input.page,
        pageSize: input.pageSize,
        pageCount: Math.max(1, Math.ceil(total / input.pageSize)),
      };
    }),

  /**
   * Log-drain connection details for the empty state / setup panel: ingest
   * endpoint URL + the tenant's ingest token masked to its last 4 chars.
   */
  ingestConnection: authedQuery.query(async ({ ctx }) => {
    const { tenant } = await requireTenant(ctx.user.id);
    const token = tenant.ingestToken ?? null;
    const origin = new URL(ctx.req.url).origin;
    return {
      ingestUrl: `${origin}/api/ingest/crawler-visit`,
      tokenConfigured: token !== null,
      maskedToken: token ? `••••${token.slice(-4)}` : null,
    };
  }),

  /**
   * AI Overviews & AI Mode (Search Console generativeAi scope): AI-surface
   * clicks/impressions by date, page, country, and device, plus an
   * overall-scope total so the panel can show AI share. Google exposes this
   * from 2026-05-18 onward and never by query. Results are cached in
   * integration_cache (provider 'gsc', 24h TTL, cost 0).
   *
   * available=false means the tenant has no usable GSC connection (or the
   * property is no longer accessible) — the panel shows a connect prompt.
   * Empty generativeAi arrays mean no AI-surface impressions in the period —
   * the panel shows a friendly empty state, not an error.
   */
  gscAiSurfaces: authedQuery
    .input(z.object({ days: daysInput }).optional())
    .query(async ({ ctx, input }): Promise<GscAiSurfacesPayload> => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const days = input?.days ?? 30;

      const endDate = new Date().toISOString().slice(0, 10);
      const requestedStart = new Date(Date.now() - (days - 1) * DAYS)
        .toISOString()
        .slice(0, 10);
      const startDate = clampGenerativeAiStartDate(requestedStart);

      // Whole range predates the generativeAi history floor → no data possible.
      if (startDate > endDate) return emptyGscAiSurfaces(days, startDate, endDate);

      const unavailable = (reason: string): GscAiSurfacesPayload => ({
        ...emptyGscAiSurfaces(days, startDate, endDate),
        available: false,
        reason,
      });

      // Resolve the tenant's connected GSC property (stored as the OAuth
      // connection's externalAccountId by Settings → Integrations).
      const gscRow = await getDb().query.integrations.findFirst({
        where: and(
          eq(integrations.tenantId, tenantId),
          eq(integrations.provider, "gsc"),
        ),
      });
      const siteUrl = gscRow?.externalAccountId ?? null;
      if (!gscRow || gscRow.status !== "connected" || !siteUrl) {
        return unavailable(
          !gscRow || gscRow.status !== "connected"
            ? "Google Search Console is not connected."
            : "No Search Console property selected — pick one in Settings → Integrations.",
        );
      }

      const paramsHashValue = hashParams({ siteUrl, startDate, endDate });
      const cached = await readGscAiCache(tenantId, paramsHashValue);
      if (cached) return cached;

      let token;
      try {
        token = await getGoogleTokenContext(tenantId, "gsc");
      } catch (err) {
        if (err instanceof GoogleNotConnectedError) return unavailable(err.message);
        throw err;
      }

      let payload: GscAiSurfacesPayload;
      try {
        const [trendRows, pageRows, countryRows, deviceRows, overallRows] =
          await Promise.all([
            gscGenerativeAiQuery(token, siteUrl, startDate, endDate, ["date"]),
            gscGenerativeAiQuery(token, siteUrl, startDate, endDate, ["page"], 25),
            gscGenerativeAiQuery(token, siteUrl, startDate, endDate, ["country"]),
            gscGenerativeAiQuery(token, siteUrl, startDate, endDate, ["device"]),
            // Overall scope (scope omitted) for AI-share-of-total.
            gscQuery(token, siteUrl, startDate, endDate, []),
          ]);

        const totals = trendRows.reduce(
          (acc, r) => ({
            clicks: acc.clicks + r.clicks,
            impressions: acc.impressions + r.impressions,
          }),
          { clicks: 0, impressions: 0 },
        );
        payload = {
          ...emptyGscAiSurfaces(days, startDate, endDate),
          trend: trendRows.map((r) => ({
            date: r.keys[0] ?? "",
            clicks: r.clicks,
            impressions: r.impressions,
            ctr: r.ctr,
          })),
          topPages: pageRows.map((r) => ({
            page: r.keys[0] ?? "",
            clicks: r.clicks,
            impressions: r.impressions,
            ctr: r.ctr,
          })),
          byCountry: countryRows.map((r) => ({
            country: r.keys[0] ?? "",
            clicks: r.clicks,
            impressions: r.impressions,
            ctr: r.ctr,
          })),
          byDevice: deviceRows.map((r) => ({
            device: r.keys[0] ?? "",
            clicks: r.clicks,
            impressions: r.impressions,
            ctr: r.ctr,
          })),
          totals: {
            ...totals,
            ctr: totals.impressions > 0 ? totals.clicks / totals.impressions : 0,
          },
          overall: {
            clicks: overallRows.reduce((s, r) => s + r.clicks, 0),
            impressions: overallRows.reduce((s, r) => s + r.impressions, 0),
          },
        };
      } catch (err) {
        // Property disconnected / no longer accessible (400/403) — degrade to
        // a connect prompt rather than a 500.
        if (err instanceof GoogleNotConnectedError) return unavailable(err.message);
        if (
          err instanceof GoogleApiError &&
          (err.statusCode === 400 || err.statusCode === 403)
        ) {
          return unavailable(
            "The connected Search Console property is no longer accessible — reconnect it in Settings → Integrations.",
          );
        }
        throw err;
      }

      await writeGscAiCache(tenantId, paramsHashValue, payload);
      return payload;
    }),
});
