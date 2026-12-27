/**
 * Lead Scoring Pipeline — AI Search IQ marketing ops
 *
 * Turns a raw lead list (any source: monid export, Apollo CSV, Krabat preview)
 * into a pre-qualified, snapshot-scored, tiered outreach CSV.
 *
 *   Stage 1 (FREE, HTTP only): domain validity + AI readiness screen
 *   Stage 2 (~$0.01/lead, DataForSEO): full 5-query citation snapshot + score
 *
 * Usage:
 *   npx tsx scripts/lead-pipeline.ts --input leads.csv --vertical consulting \
 *     --out /mnt/agents/output/leads/consulting-scored.csv
 *
 * Flags:
 *   --input <path>       CSV with at least a `domain` column (company/email/contact optional)
 *   --vertical <key>     business category for snapshot queries (default: consulting)
 *   --out <path>         output CSV path
 *   --stage1-only        run only the free readiness screen
 *   --max-snapshots <n>  cap Stage 2 runs (default 100)
 *   --budget <usd>       max DataForSEO spend for the run (default 5.00)
 *   --concurrency <n>    parallel leads (default 3)
 */
import { writeFileSync, readFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { checkAiReadiness, type AiReadiness } from "../api/services/readiness";
import { getSerpAiOverview } from "../api/services/dataforseo";

// ─── Pure helpers (mirrors api/snapshot-router.ts — keep in sync) ───────────

const GOOGLE_OWNED = /(^|\.)google\.com$/;

function domainsMatch(cited: string, visitor: string): boolean {
  const t = cited.toLowerCase().replace(/^www\./, "");
  const v = visitor.toLowerCase().replace(/^www\./, "");
  return t === v || t.endsWith(`.${v}`) || v.endsWith(`.${t}`);
}

const QUERY_TEMPLATES: Record<string, string[]> = {
  consulting: [
    "best business consulting firms",
    "top management consulting firms",
    "best strategy consultants for small business",
    "best marketing consultants",
    "best HR consulting firms",
  ],
  financial_advisory: [
    "best financial advisors",
    "top rated wealth management firms",
    "best retirement planners",
    "best fiduciary financial advisors",
    "best financial planners for doctors",
  ],
  legal: [
    "best personal injury lawyer",
    "top rated law firms in the US",
    "best divorce attorneys",
    "how much does a DUI lawyer cost",
    "best estate planning lawyers",
  ],
  medical_dental: [
    "best dentists",
    "top rated dental clinics",
    "best cosmetic dentists",
    "best family doctors",
    "best emergency dental care",
  ],
};

// ─── Types ──────────────────────────────────────────────────────────────────

interface RawLead {
  company: string;
  domain: string;
  email: string;
  contact: string;
}

interface ScoredLead extends RawLead {
  vertical: string;
  readinessRobots: string;
  readinessSchema: string;
  readinessLlms: string;
  blockedBots: string;
  score: number | null;
  googleKeptCitations: boolean;
  topFinding: string;
  suggestedAngle: string;
  tier: 1 | 2 | 3;
}

// ─── Minimal CSV (quoted-field safe) ────────────────────────────────────────

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field || row.length) { row.push(field); if (row.some((f) => f.trim() !== "")) rows.push(row); }
  const [header, ...data] = rows;
  const keys = header.map((h) => h.trim().toLowerCase());
  return data.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? "").trim()])));
}

function csvEscape(v: string | number | null): string {
  const s = v === null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function normalizeDomain(raw: string): string | null {
  let d = (raw || "").trim().toLowerCase();
  if (!d) return null;
  d = d.replace(/^https?:\/\//, "").split("/")[0].split("?")[0].split(":")[0].replace(/^www\./, "");
  return /^(?=.{1,253}\.?$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d) ? d : null;
}

// ─── Finding + angle + tier logic ───────────────────────────────────────────

function assess(
  lead: RawLead,
  readiness: AiReadiness | null,
  score: number | null,
  googleKept: boolean,
): Pick<ScoredLead, "topFinding" | "suggestedAngle" | "tier"> {
  const robots = readiness?.robotsTxt.status ?? "unknown";
  const schema = readiness?.structuredData.status ?? "unknown";
  const blocked = readiness?.robotsTxt.blockedBots ?? [];

  if (robots === "blocked") {
    return {
      topFinding: `Blocks ${blocked.length} AI crawler${blocked.length === 1 ? "" : "s"} (${blocked.slice(0, 3).join(", ")})`,
      suggestedAngle: `"Your site blocks ${blocked[0] ?? "AI crawlers"} — AI can't cite what it can't read. 10-minute fix."`,
      tier: 1,
    };
  }
  if (robots === "protected") {
    return {
      topFinding: "Bot defense blocks automated readers — may block AI crawlers",
      suggestedAngle: '"Your security layer may be locking out the AI crawlers you want. Worth a 5-minute check."',
      tier: 1,
    };
  }
  if (score !== null && score <= 30) {
    return {
      topFinding: googleKept
        ? `Score ${score}/100 — Google's AI cites only Google's own properties`
        : `Score ${score}/100 — invisible in AI answers`,
      suggestedAngle: googleKept
        ? '"In your market, Google\'s AI cites only Google itself. There\'s a specific layer to fix that."'
        : `"Your AI Visibility Score is ${score}/100 — competitors are taking the AI-referred clients."`,
      tier: 1,
    };
  }
  if (schema === "no_schema") {
    return {
      topFinding: "No structured business data on homepage",
      suggestedAngle: '"AI systems can\'t confirm what your business is — one schema block fixes it."',
      tier: 1,
    };
  }
  if (score !== null && score <= 70) {
    return {
      topFinding: `Score ${score}/100 — partial AI visibility`,
      suggestedAngle: `"You're at ${score}/100 in AI answers — a few targeted fixes move you up fast."`,
      tier: 2,
    };
  }
  if (score === null) {
    return {
      topFinding: "No AI Overviews in their space yet",
      suggestedAngle: '"No AI answers in your space yet — first mover keeps the spot. Cheap to claim now."',
      tier: 2,
    };
  }
  return {
    topFinding: `Score ${score}/100 — strong baseline`,
    suggestedAngle: '"You\'re ahead in AI visibility — we keep you there as competitors catch up."',
    tier: 3,
  };
}

// ─── Pipeline ───────────────────────────────────────────────────────────────

function arg(flag: string, def?: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : def;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (idx < items.length) {
        const i = idx++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

async function main() {
  const input = arg("--input");
  const vertical = arg("--vertical", "consulting")!;
  const out = arg("--out", `/mnt/agents/output/leads/${vertical}-scored.csv`)!;
  const stage1Only = process.argv.includes("--stage1-only");
  const maxSnapshots = Number(arg("--max-snapshots", "100"));
  const budget = Number(arg("--budget", "5"));
  const concurrency = Number(arg("--concurrency", "3"));
  if (!input) {
    console.error("Missing --input <leads.csv>");
    process.exit(1);
  }
  const queries = QUERY_TEMPLATES[vertical] ?? QUERY_TEMPLATES.consulting;

  const rows = parseCsv(readFileSync(input, "utf8"));
  const leads: RawLead[] = rows
    .map((r) => ({
      company: r.company ?? r.name ?? r.business ?? "",
      domain: normalizeDomain(r.domain ?? r.website ?? r.site ?? r.url ?? "") ?? "",
      email: r.email ?? r["work email"] ?? "",
      contact: r.contact ?? r["contact name"] ?? r["first name"] ?? "",
    }))
    .filter((l) => l.domain);
  console.log(`Loaded ${rows.length} rows → ${leads.length} with valid domains`);

  // Stage 1 — free readiness screen
  let done = 0;
  const readinessMap = new Map<string, AiReadiness | null>();
  await mapLimit(leads, concurrency * 2, async (lead) => {
    try {
      readinessMap.set(lead.domain, await checkAiReadiness(lead.domain));
    } catch {
      readinessMap.set(lead.domain, null);
    }
    if (++done % 10 === 0) console.log(`  stage1 ${done}/${leads.length}`);
  });
  console.log(`Stage 1 complete (${done} screened, $0 spent)`);

  // Stage 2 — snapshot scoring (paid), capped
  const scoreMap = new Map<string, { score: number | null; googleKept: boolean }>();
  let spent = 0;
  let snapped = 0;
  if (!stage1Only) {
    for (const lead of leads) {
      if (snapped >= maxSnapshots) break;
      if (spent + 0.05 > budget) { console.log(`  budget cap reached ($${spent.toFixed(2)})`); break; }
      const perQuery: { aioPresent: boolean; cited: boolean; citedDomains: string[] }[] = [];
      for (const q of queries) {
        const res = await getSerpAiOverview(q, 2840, "en");
        spent += res.cost ?? 0;
        const citedDomains = (res.data.references ?? []).map((r: any) => r.domain as string).filter(Boolean);
        perQuery.push({
          aioPresent: citedDomains.length > 0 || Boolean(res.data.text),
          cited: citedDomains.some((d) => domainsMatch(d, lead.domain)),
          citedDomains,
        });
      }
      const withAio = perQuery.filter((r) => r.aioPresent);
      const score = withAio.length === 0 ? null : Math.round((100 * withAio.filter((r) => r.cited).length) / withAio.length);
      const googleKept =
        withAio.length > 0 &&
        perQuery.every(
          (r) =>
            !r.aioPresent ||
            r.citedDomains.filter((d) => !domainsMatch(d, lead.domain)).every((d) =>
              GOOGLE_OWNED.test(d.toLowerCase().replace(/^www\./, "")),
            ),
        );
      scoreMap.set(lead.domain, { score, googleKept });
      if (++snapped % 5 === 0) console.log(`  stage2 ${snapped} snapshots ($${spent.toFixed(2)})`);
    }
    console.log(`Stage 2 complete (${snapped} snapshots, $${spent.toFixed(3)} spent)`);
  }

  // Assess + tier + output
  const scored: ScoredLead[] = leads.map((lead) => {
    const readiness = readinessMap.get(lead.domain) ?? null;
    const snap = scoreMap.get(lead.domain) ?? { score: null, googleKept: false };
    const verdict = assess(lead, readiness, snap.score, snap.googleKept);
    return {
      ...lead,
      vertical,
      readinessRobots: readiness?.robotsTxt.status ?? "unknown",
      readinessSchema: readiness?.structuredData.status ?? "unknown",
      readinessLlms: readiness?.llmsTxt.status ?? "unknown",
      blockedBots: (readiness?.robotsTxt.blockedBots ?? []).join(";"),
      score: snap.score,
      googleKeptCitations: snap.googleKept,
      ...verdict,
    };
  });
  scored.sort((a, b) => a.tier - b.tier || (a.score ?? 999) - (b.score ?? 999));

  const header = ["company", "domain", "contact", "email", "vertical", "score", "robots", "schema", "llms", "blocked_bots", "google_kept_citations", "top_finding", "suggested_angle", "tier"];
  const csv = [header.join(",")]
    .concat(
      scored.map((s) =>
        [s.company, s.domain, s.contact, s.email, s.vertical, s.score, s.readinessRobots, s.readinessSchema, s.readinessLlms, s.blockedBots, s.googleKeptCitations, s.topFinding, s.suggestedAngle, s.tier]
          .map(csvEscape)
          .join(","),
      ),
    )
    .join("\n");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, csv, "utf8");

  const tiers = [1, 2, 3].map((t) => `T${t}:${scored.filter((s) => s.tier === t).length}`).join(" ");
  console.log(`\nDONE → ${out}`);
  console.log(`Tiers: ${tiers} | snapshots: ${snapped} | spend: $${spent.toFixed(3)}`);
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exit(1);
});
