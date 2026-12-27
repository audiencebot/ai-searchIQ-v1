import { createHash } from "crypto";
import { and, count, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  BUSINESS_CATEGORIES,
  BUSINESS_CATEGORY_LABELS,
  type BusinessCategory,
} from "@contracts/constants";
import { snapshotLeads, tenants, type SnapshotQueryResult } from "@db/schema";
import { createRouter, publicQuery } from "./middleware";
import { getDb } from "./queries/connection";
import {
  getSerpAiOverview,
  isDataForSeoConfigured,
} from "./services/dataforseo";
import { sendEmail, snapshotResultsEmail, staffNotifyEmail } from "./services/email";
import { checkAiReadiness, type AiReadiness, type ReadinessFetcher } from "./services/readiness";

/**
 * Free AI Visibility Snapshot — public lead magnet (/snapshot, no auth).
 *
 * runSnapshot: 5 buyer-intent queries → DataForSEO AI Overview citation
 * check → 0–100 visibility score. FREE tier returns score + per-query
 * verdict + exactly ONE revealed competitor; the full cited-domain lists are
 * gated behind unlockSnapshot (email capture). NO tenant data is touched —
 * leads persist to the public `snapshot_leads` table.
 *
 * Spend control: rate limits are enforced BEFORE any DataForSEO call —
 * max 3 runs/IP/hour (sha256 IP hash, raw IPs never stored) and a global
 * daily cap (SNAPSHOT_DAILY_CAP, default 200) counted from snapshot_leads.
 */

// ─── Query templates (5 buyer-intent queries per category) ──────────────────

interface QueryTemplate {
  /** Used when the visitor supplied a city/region. `{city}` is replaced. */
  local: string;
  /** Used without a city — national phrasing, no "in {city}". */
  national: string;
}

export const SNAPSHOT_QUERY_TEMPLATES: Record<BusinessCategory, QueryTemplate[]> = {
  legal: [
    { local: "best personal injury lawyer in {city}", national: "best personal injury lawyer" },
    { local: "top rated law firm near {city}", national: "top rated law firms in the US" },
    { local: "who is the best divorce attorney in {city}", national: "best divorce attorneys" },
    { local: "how much does a DUI lawyer cost in {city}", national: "how much does a DUI lawyer cost" },
    { local: "best estate planning lawyer in {city}", national: "best estate planning lawyers" },
  ],
  accounting: [
    { local: "best accountant in {city}", national: "best accountants for small business" },
    { local: "top rated CPA near {city}", national: "top rated CPA firms" },
    { local: "best tax preparer in {city}", national: "best tax preparation services" },
    { local: "small business bookkeeping services in {city}", national: "best small business bookkeeping services" },
    { local: "who can help with back taxes in {city}", national: "best tax relief companies" },
  ],
  consulting: [
    { local: "best business consultant in {city}", national: "best business consulting firms" },
    { local: "top management consulting firms near {city}", national: "top management consulting firms" },
    { local: "best strategy consultant for small business in {city}", national: "best strategy consultants for small business" },
    { local: "best marketing consultant in {city}", national: "best marketing consultants" },
    { local: "best HR consulting firm in {city}", national: "best HR consulting firms" },
  ],
  financial_advisory: [
    { local: "best financial advisor in {city}", national: "best financial advisors" },
    { local: "top rated wealth management firm near {city}", national: "top rated wealth management firms" },
    { local: "best retirement planner in {city}", national: "best retirement planners" },
    { local: "fiduciary financial advisor in {city}", national: "best fiduciary financial advisors" },
    { local: "best financial planner for doctors in {city}", national: "best financial planners for doctors" },
  ],
  medical_dental: [
    { local: "best dentist in {city}", national: "best dentists" },
    { local: "top rated dental clinic near {city}", national: "top rated dental clinics" },
    { local: "best cosmetic dentist in {city}", national: "best cosmetic dentists" },
    { local: "best family doctor in {city}", national: "best family doctors" },
    { local: "emergency dentist in {city}", national: "best emergency dental care" },
  ],
  real_estate: [
    { local: "best realtor in {city}", national: "best realtors" },
    { local: "top rated real estate agent near {city}", national: "top rated real estate agents" },
    { local: "best real estate agency in {city}", national: "best real estate agencies" },
    { local: "who is the best listing agent in {city}", national: "best listing agents" },
    { local: "best property management company in {city}", national: "best property management companies" },
  ],
  marketing_agency: [
    { local: "best marketing agency in {city}", national: "best marketing agencies" },
    { local: "top rated SEO agency near {city}", national: "top rated SEO agencies" },
    { local: "best digital marketing firm in {city}", national: "best digital marketing firms" },
    { local: "best social media marketing agency in {city}", national: "best social media marketing agencies" },
    { local: "who is the best PPC agency in {city}", national: "best PPC agencies" },
  ],
  other: [
    { local: "best local businesses in {city}", national: "best local businesses" },
    { local: "top rated companies near {city}", national: "top rated companies" },
    { local: "best small businesses in {city}", national: "best small businesses" },
    { local: "most recommended businesses in {city}", national: "most recommended businesses" },
    { local: "best professional services in {city}", national: "best professional services" },
  ],
};

/** Build the 5 buyer-intent queries for a run (city optional). */
export function buildSnapshotQueries(
  category: BusinessCategory,
  city?: string | null,
): string[] {
  const cleanCity = city?.trim() || null;
  return SNAPSHOT_QUERY_TEMPLATES[category].map((t) =>
    cleanCity ? t.local.replace("{city}", cleanCity) : t.national,
  );
}

// ─── Domain helpers (same tolerant matching as citations gap-check) ─────────

/** Normalize a visitor-supplied domain; null when not a valid hostname. */
export function normalizeVisitorDomain(raw: string): string | null {
  let d = raw.trim().toLowerCase();
  if (!d || d.length > 255) return null;
  d = d.replace(/^https?:\/\//, "").split("/")[0].split("?")[0].split(":")[0];
  d = d.replace(/^www\./, "");
  if (!/^(?=.{1,253}\.?$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) {
    return null;
  }
  return d;
}

/** www/subdomain-tolerant domain equality (mirrors citations gap-check). */
export function domainsMatch(citedDomain: string, visitorDomain: string): boolean {
  const t = citedDomain.toLowerCase().replace(/^www\./, "");
  const v = visitorDomain.toLowerCase().replace(/^www\./, "");
  return t === v || t.endsWith(`.${v}`) || v.endsWith(`.${t}`);
}

// ─── Scoring / competitor math (pure — smoke-tested) ────────────────────────

/** 0–100 score over queries WITH an AI Overview; null when none had one. */
export function scoreSnapshot(results: SnapshotQueryResult[]): number | null {
  const withAio = results.filter((r) => r.aioPresent);
  if (withAio.length === 0) return null;
  const cited = withAio.filter((r) => r.cited).length;
  return Math.round((100 * cited) / withAio.length);
}

/** Google-owned domains are not competitors — local AIOs cite Google's own
 * properties (Maps/GBP). Excluded from the competitor reveal (2026-12-27).
 * Exported for the Initial Audit competitor leaderboard (same rule). */
export const GOOGLE_OWNED = /(^|\.)google\.com$/;

/** Most frequently cited domain across queries, excluding the visitor. */
export function pickTopCompetitor(
  results: SnapshotQueryResult[],
  visitorDomain: string,
): string | null {
  const counts = new Map<string, number>();
  for (const r of results) {
    for (const d of new Set(r.citedDomains)) {
      if (domainsMatch(d, visitorDomain)) continue;
      if (GOOGLE_OWNED.test(d.toLowerCase().replace(/^www\./, ""))) continue;
      counts.set(d, (counts.get(d) ?? 0) + 1);
    }
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [domain, n] of counts) {
    if (n > bestCount) {
      best = domain;
      bestCount = n;
    }
  }
  return best;
}

// ─── Rate limiting (pure predicate — smoke-tested; DB counts in router) ─────

export const SNAPSHOT_IP_LIMIT_PER_HOUR = 3;

export function snapshotDailyCap(): number {
  const raw = Number.parseInt(process.env.SNAPSHOT_DAILY_CAP ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 200;
}

export function checkSnapshotRateLimits(args: {
  ipRunsLastHour: number;
  runsToday: number;
  dailyCap: number;
  ipLimitPerHour?: number;
}): { allowed: true } | { allowed: false; reason: "ip" | "global" } {
  if (args.ipRunsLastHour >= (args.ipLimitPerHour ?? SNAPSHOT_IP_LIMIT_PER_HOUR)) {
    return { allowed: false, reason: "ip" };
  }
  if (args.runsToday >= args.dailyCap) {
    return { allowed: false, reason: "global" };
  }
  return { allowed: true };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function callerIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("x-real-ip") ?? "unknown";
}

// ─── Snapshot execution (fetcher injectable — smoke tests mock DataForSEO) ──

export interface SnapshotAioFetchResult {
  text: string | null;
  references: { domain: string; url: string; title: string }[];
  cost: number;
}

export type SnapshotAioFetcher = (query: string) => Promise<SnapshotAioFetchResult>;

export interface SnapshotExecution {
  results: SnapshotQueryResult[];
  score: number | null;
  topCompetitor: string | null;
  runCost: number;
}

export async function executeSnapshot(args: {
  domain: string;
  category: BusinessCategory;
  city?: string | null;
  fetchAio: SnapshotAioFetcher;
}): Promise<SnapshotExecution> {
  const queries = buildSnapshotQueries(args.category, args.city);
  const settled = await Promise.all(
    queries.map(async (query) => {
      const aio = await args.fetchAio(query);
      const aioPresent = aio.text !== null || aio.references.length > 0;
      const citedDomains = [
        ...new Set(aio.references.map((r) => r.domain.toLowerCase().replace(/^www\./, ""))),
      ];
      return {
        query,
        aioPresent,
        cited: citedDomains.some((d) => domainsMatch(d, args.domain)),
        citedDomains,
        cost: aio.cost,
      };
    }),
  );
  const results: SnapshotQueryResult[] = settled.map((s) => ({
    query: s.query,
    aioPresent: s.aioPresent,
    cited: s.cited,
    citedDomains: s.citedDomains,
  }));
  return {
    results,
    score: scoreSnapshot(results),
    topCompetitor: pickTopCompetitor(results, args.domain),
    runCost: settled.reduce((sum, r) => sum + r.cost, 0),
  };
}

/** Production fetcher: DataForSEO live AIO call (no tenant cache — public). */
const liveFetcher: SnapshotAioFetcher = async (query) => {
  const res = await getSerpAiOverview(query, 2840, "en");
  return { text: res.data.text, references: res.data.references, cost: res.cost };
};

export interface SnapshotRun {
  execution: SnapshotExecution;
  readiness: AiReadiness;
}

/**
 * Full snapshot run: the 5 DataForSEO AIO queries IN PARALLEL with the
 * zero-cost AI Readiness checks against the visitor's own domain. Throws
 * only if the DataForSEO execution fails — checkAiReadiness never throws
 * (every readiness failure degrades to `unknown`). fetchWeb is injectable
 * so smoke tests never touch a live domain.
 */
export async function executeSnapshotRun(args: {
  domain: string;
  category: BusinessCategory;
  city?: string | null;
  fetchAio: SnapshotAioFetcher;
  fetchWeb?: ReadinessFetcher;
}): Promise<SnapshotRun> {
  const readinessPromise = checkAiReadiness(
    args.domain,
    args.fetchWeb ? { fetchImpl: args.fetchWeb } : {},
  );
  const execution = await executeSnapshot(args);
  return { execution, readiness: await readinessPromise };
}

// ─── email_log needs a tenantId (FK) — reuse the magic-auth fallback ─────────

async function emailLogTenantId(): Promise<number> {
  const db = getDb();
  const first = await db.query.tenants.findFirst({
    orderBy: sql`${tenants.id} ASC`,
  });
  return first?.id ?? 1;
}

// ─── Router ──────────────────────────────────────────────────────────────────

const runInput = z.object({
  domain: z.string().trim().min(3).max(255),
  category: z.enum(BUSINESS_CATEGORIES),
  city: z.string().trim().max(255).optional(),
});

export const snapshotRouter = createRouter({
  runSnapshot: publicQuery.input(runInput).mutation(async ({ input, ctx }) => {
    const db = getDb();

    const domain = normalizeVisitorDomain(input.domain);
    if (!domain) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "That doesn't look like a valid domain. Enter it like yourbusiness.com",
      });
    }

    if (!isDataForSeoConfigured()) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Our snapshot tool is temporarily unavailable. Please try again shortly.",
      });
    }

    // ── Rate limits BEFORE any DataForSEO spend ──
    const ipHash = sha256(callerIp(ctx.req));
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);

    const [ipRows, todayRows] = await Promise.all([
      db
        .select({ value: count() })
        .from(snapshotLeads)
        .where(
          and(
            eq(snapshotLeads.ipHash, ipHash),
            gte(snapshotLeads.createdAt, oneHourAgo),
          ),
        ),
      db
        .select({ value: count() })
        .from(snapshotLeads)
        .where(gte(snapshotLeads.createdAt, startOfDay)),
    ]);

    const verdict = checkSnapshotRateLimits({
      ipRunsLastHour: ipRows[0]?.value ?? 0,
      runsToday: todayRows[0]?.value ?? 0,
      dailyCap: snapshotDailyCap(),
    });
    if (!verdict.allowed) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message:
          verdict.reason === "ip"
            ? "You've used your free snapshots for now — try again in about an hour, or book a full Initial Audit and we'll run the deep dive for you."
            : "We're at capacity for free snapshots today — please try again tomorrow, or book a full Initial Audit and we'll run yours right away.",
      });
    }

    // ── Run the snapshot: 5 live DataForSEO AIO calls IN PARALLEL with the
    // zero-cost AI Readiness checks against the visitor's own domain ──
    let run: SnapshotRun;
    try {
      run = await executeSnapshotRun({
        domain,
        category: input.category,
        city: input.city,
        fetchAio: liveFetcher,
      });
    } catch (err) {
      console.error("[snapshot] DataForSEO failure:", err);
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message:
          "Google's data partner hiccuped on that run. Please try again — it usually works on retry.",
      });
    }
    const { execution, readiness } = run;

    // ── Persist the lead (email NULL until the unlock gate) ──
    const [inserted] = await db
      .insert(snapshotLeads)
      .values({
        domain,
        category: input.category,
        city: input.city?.trim() || null,
        score: execution.score,
        resultsJson: execution.results,
        readinessJson: readiness,
        runCost: execution.runCost,
        ipHash,
      })
      .$returningId();

    // ── FREE tier: score, per-query verdict, ONE revealed competitor,
    // plus the full AI Readiness summary (it's the teaser) ──
    return {
      runId: inserted.id,
      domain,
      score: execution.score,
      results: execution.results.map((r) => ({
        query: r.query,
        aioPresent: r.aioPresent,
        cited: r.cited,
      })),
      topCompetitor: execution.topCompetitor,
      readiness,
    };
  }),

  unlockSnapshot: publicQuery
    .input(
      z.object({
        runId: z.number().int().positive(),
        email: z.string().trim().email("Please enter a valid email address").max(320),
      }),
    )
    .mutation(async ({ input }) => {
      const db = getDb();
      const email = input.email.toLowerCase();

      const lead = await db.query.snapshotLeads.findFirst({
        where: eq(snapshotLeads.id, input.runId),
      });
      if (!lead) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "We couldn't find that snapshot run. Please run a new one.",
        });
      }

      // Store the email on the lead row (idempotent re-unlock allowed).
      await db
        .update(snapshotLeads)
        .set({ email })
        .where(eq(snapshotLeads.id, lead.id));

      // Aggregate competitor citation counts for the full-results email.
      const competitorCounts = new Map<string, number>();
      for (const r of lead.resultsJson) {
        for (const d of new Set(r.citedDomains)) {
          if (domainsMatch(d, lead.domain)) continue;
          if (GOOGLE_OWNED.test(d.toLowerCase().replace(/^www\./, ""))) continue;
          competitorCounts.set(d, (competitorCounts.get(d) ?? 0) + 1);
        }
      }
      const competitors = [...competitorCounts.entries()]
        .map(([domain, n]) => ({ domain, citedIn: n }))
        .sort((a, b) => b.citedIn - a.citedIn);

      // "Google kept every citation": AIOs existed, every citation pointed at
      // Google-owned properties, no competitor domains survived the filter.
      const anyAio = lead.resultsJson.some((r) => r.aioPresent);
      const googleKeptCitations =
        anyAio &&
        competitors.length === 0 &&
        lead.resultsJson.some((r) =>
          r.citedDomains.some((d) =>
            GOOGLE_OWNED.test(d.toLowerCase().replace(/^www\./, "")),
          ),
        );

      const readiness = lead.readinessJson ?? null;

      const { subject, html } = snapshotResultsEmail({
        domain: lead.domain,
        categoryLabel:
          BUSINESS_CATEGORY_LABELS[lead.category as BusinessCategory] ?? lead.category,
        city: lead.city,
        score: lead.score,
        results: lead.resultsJson,
        competitors,
        googleKeptCitations,
        readiness,
      });

      const logTenantId = await emailLogTenantId();
      // Both sends are fire-and-log — sendEmail never throws.
      const [leadSend] = await Promise.all([
        sendEmail({ to: email, subject, html, tenantId: logTenantId }),
        sendEmail({
          to: staffNotifyEmail(),
          subject: `New snapshot lead: ${email} — ${lead.domain} — score ${lead.score ?? "n/a"}`,
          html: `<p>New snapshot lead: <strong>${email}</strong> — ${lead.domain} — score ${lead.score ?? "n/a"}</p>`,
          tenantId: logTenantId,
        }),
      ]);

      return {
        ok: true,
        emailSent: leadSend.ok,
        score: lead.score,
        results: lead.resultsJson,
        competitors,
        googleKeptCitations,
        readiness,
      };
    }),
});
