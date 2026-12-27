/**
 * AI Readiness checks — zero-cost, plain-HTTP diagnostics run against the
 * visitor's OWN domain during the free snapshot (no third-party API).
 *
 *   1. robots.txt AI-crawler rules — are GPTBot / ClaudeBot / PerplexityBot
 *      etc. allowed to read the site at all?
 *   2. Homepage JSON-LD structured data — does the site declare its business
 *      type (LocalBusiness or a subtype) so AI systems can confirm it?
 *   3. llms.txt — an emerging convention (NOT a proven visibility factor —
 *      honest framing everywhere it appears).
 *
 * checkAiReadiness NEVER throws: every network/parse failure degrades to
 * `unknown`. All outbound fetches go ONLY to the visitor-supplied domain
 * (SSRF hygiene: http/https only, no IP literals, no localhost, max 2
 * redirects, 5s timeout, browser-like UA, ~500KB read cap).
 *
 * The fetcher is injectable so smoke tests mock every byte (no live fetches).
 */

export const AI_CRAWLER_BOTS = [
  "GPTBot",
  "ChatGPT-User",
  "ClaudeBot",
  "PerplexityBot",
  "Google-Extended",
  "CCBot",
] as const;

export type RobotsTxtStatus = "blocked" | "allowed" | "no_robots_txt" | "protected" | "unknown";
export type StructuredDataStatus = "local_schema" | "other_schema" | "no_schema" | "protected" | "unknown";
export type LlmsTxtStatus = "present" | "missing" | "unknown";

export interface AiReadiness {
  robotsTxt: {
    status: RobotsTxtStatus;
    /** AI crawler tokens disallowed from `/` (empty unless blocked). */
    blockedBots: string[];
    note: string;
  };
  structuredData: {
    status: StructuredDataStatus;
    /** Distinct @type values found across all parseable JSON-LD blocks. */
    schemaTypes: string[];
    note: string;
  };
  llmsTxt: { status: LlmsTxtStatus; note: string };
  /** ISO timestamp of the check run. */
  checkedAt: string;
}

/** Fetch contract — matches global fetch's relevant surface (mockable). */
export type ReadinessFetcher = (
  url: string,
  init?: {
    redirect?: "manual" | "follow";
    signal?: AbortSignal;
    headers?: Record<string, string>;
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

const USER_AGENT = "Mozilla/5.0 (compatible; AISearchIQ-Snapshot/1.0)";
const TIMEOUT_MS = 5_000;
const MAX_BYTES = 500_000;
const MAX_REDIRECTS = 2;

// ─── SSRF hygiene ───────────────────────────────────────────────────────────

/** Visitor domains come pre-normalized; still reject anything dangerous. */
function isFetchableHost(domain: string): boolean {
  if (!/^[a-z0-9.-]+$/.test(domain)) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(domain)) return false; // IPv4 literal
  if (domain.includes(":")) return false; // IPv6 / ports
  if (domain === "localhost" || domain.endsWith(".localhost")) return false;
  const tld = domain.split(".").pop() ?? "";
  if (["local", "internal", "intranet", "corp", "lan"].includes(tld)) return false;
  return domain.includes(".");
}

// ─── HTTP helper (max 2 redirects, 5s timeout, ~500KB cap) ─────────────────

interface FetchTextResult {
  kind: "ok" | "http_error" | "network_error";
  status: number;
  text: string;
}

async function fetchText(
  startUrl: string,
  fetchImpl: ReadinessFetcher,
): Promise<FetchTextResult> {
  let url = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    try {
      res = await fetchImpl(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html,text/plain,application/json,*/*",
        },
      });
    } catch {
      return { kind: "network_error", status: 0, text: "" };
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return { kind: "http_error", status: res.status, text: "" };
      let next: URL;
      try {
        next = new URL(loc, url);
      } catch {
        return { kind: "http_error", status: res.status, text: "" };
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        return { kind: "http_error", status: res.status, text: "" };
      }
      url = next.toString();
      continue;
    }
    let text = "";
    try {
      text = (await res.text()).slice(0, MAX_BYTES);
    } catch {
      return { kind: "network_error", status: res.status, text: "" };
    }
    return res.ok
      ? { kind: "ok", status: res.status, text }
      : { kind: "http_error", status: res.status, text };
  }
  return { kind: "network_error", status: 0, text: "" }; // redirect loop
}

/** Try the apex first, fall back to www on network/5xx failure only. */
async function fetchFromDomain(
  domain: string,
  path: string,
  fetchImpl: ReadinessFetcher,
): Promise<FetchTextResult> {
  const apex = await fetchText(`https://${domain}${path}`, fetchImpl);
  if (apex.kind === "ok" || apex.kind === "http_error") {
    // A definitive HTTP answer (including 404) from the apex stands —
    // except 5xx, which may be an apex-only misconfiguration.
    if (apex.kind === "ok" || apex.status < 500) return apex;
  }
  return fetchText(`https://www.${domain}${path}`, fetchImpl);
}

// ─── Check 1: robots.txt AI-crawler rules ───────────────────────────────────

interface RobotsGroup {
  agents: string[];
  disallow: string[];
  allow: string[];
}

/** Parse robots.txt into user-agent groups (records separated by rules). */
export function parseRobotsGroups(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let pendingAgents: string[] = [];
  let current: RobotsGroup | null = null;

  const flushAgents = (): RobotsGroup | null => {
    if (pendingAgents.length > 0) {
      const group: RobotsGroup = { agents: pendingAgents, disallow: [], allow: [] };
      groups.push(group);
      pendingAgents = [];
      return group;
    }
    return null;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue; // malformed line — ignore
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === "user-agent") {
      // A user-agent line AFTER rules starts a new record.
      if (current && (current.disallow.length > 0 || current.allow.length > 0)) {
        current = null;
      }
      pendingAgents.push(value.toLowerCase());
    } else if (field === "disallow") {
      current = flushAgents() ?? current;
      if (current && value) current.disallow.push(value);
    } else if (field === "allow") {
      current = flushAgents() ?? current;
      if (current && value) current.allow.push(value);
    } else {
      // sitemap / crawl-delay / unknown fields end a record too.
      flushAgents();
      current = null;
    }
  }
  return groups;
}

/**
 * Is `bot` disallowed from `/`? Most specific matching group wins
 * (longest matching user-agent token); `User-agent: *` is the fallback.
 * `Disallow: /` blocks; an equally-long `Allow: /` wins the tie
 * (robots tie-break: least restrictive rule).
 */
export function isBotBlocked(groups: RobotsGroup[], bot: string): boolean {
  const botLc = bot.toLowerCase();
  let bestLen = 0;
  let best: RobotsGroup[] = [];
  for (const g of groups) {
    for (const agent of g.agents) {
      if (agent === "*") {
        if (bestLen === 0) {
          best.push(g);
        }
      } else if (botLc.includes(agent) && agent.length > 0) {
        if (agent.length > bestLen) {
          bestLen = agent.length;
          best = [g];
        } else if (agent.length === bestLen && !best.includes(g)) {
          best.push(g);
        }
      }
    }
  }
  let blocked = false;
  for (const g of best) {
    for (const path of g.disallow) {
      if (path === "/" || path === "/*") blocked = true;
    }
    for (const path of g.allow) {
      // Equal-or-longer Allow wins the tie for `/`.
      if (path === "/" || path === "/*") blocked = false;
    }
  }
  return blocked;
}

async function checkRobotsTxt(
  domain: string,
  fetchImpl: ReadinessFetcher,
): Promise<AiReadiness["robotsTxt"]> {
  const res = await fetchFromDomain(domain, "/robots.txt", fetchImpl);
  if (res.kind === "network_error") {
    return { status: "unknown", blockedBots: [], note: "robots.txt could not be fetched (timeout or network error)" };
  }
  if (res.status === 404) {
    return { status: "no_robots_txt", blockedBots: [], note: "no robots.txt — crawlers default to allowed" };
  }
  // 401/403 = WAF/bot defense answered instead of the site (verified live on
  // crosscountry-consulting.com 2026-12-27). Distinct status — the defense
  // layer itself is the finding worth educating about.
  if (res.status === 401 || res.status === 403) {
    return {
      status: "protected",
      blockedBots: [],
      note: `bot defense blocked our read (HTTP ${res.status}) — the same layer may block AI crawlers; worth verifying with your web team`,
    };
  }
  if (res.kind === "http_error") {
    return { status: "unknown", blockedBots: [], note: `robots.txt returned HTTP ${res.status}` };
  }
  const groups = parseRobotsGroups(res.text);
  const blockedBots = AI_CRAWLER_BOTS.filter((bot) => isBotBlocked(groups, bot));
  if (blockedBots.length > 0) {
    return {
      status: "blocked",
      blockedBots,
      note: `${blockedBots.length} AI crawler${blockedBots.length === 1 ? "" : "s"} blocked: ${blockedBots.join(", ")}`,
    };
  }
  return { status: "allowed", blockedBots: [], note: "AI crawlers can read your site" };
}

// ─── Check 2: homepage JSON-LD structured data ──────────────────────────────

/** schema.org LocalBusiness and its common subtypes (case-insensitive). */
const LOCAL_BUSINESS_TYPES = new Set(
  [
    "LocalBusiness", "ProfessionalService", "LegalService", "Attorney", "Notary",
    "Accountant", "AccountingService", "FinancialService", "InsuranceAgency",
    "BankOrCreditUnion", "Dentist", "Physician", "MedicalBusiness", "MedicalClinic",
    "Hospital", "Pharmacy", "RealEstateAgent", "LodgingBusiness", "Hotel", "Motel",
    "Restaurant", "FastFoodRestaurant", "Bakery", "BarOrPub", "CafeOrCoffeeShop",
    "Brewery", "Winery", "FoodEstablishment", "Store", "BookStore", "ClothingStore",
    "GroceryStore", "HardwareStore", "PetStore", "JewelryStore", "FurnitureStore",
    "ElectronicsStore", "AutomotiveBusiness", "AutoRepair", "AutoDealer", "GasStation",
    "HealthAndBeautyBusiness", "BeautySalon", "HairSalon", "DaySpa", "HealthClub",
    "HomeAndConstructionBusiness", "Electrician", "GeneralContractor", "HVACBusiness",
    "HousePainter", "Locksmith", "MovingCompany", "Plumber", "RoofingContractor",
    "EmploymentAgency", "TravelAgency", "ChildCare", "SelfStorage", "DryCleaningOrLaundry",
    "SportsActivityLocation", "EntertainmentBusiness", "AnimalShelter",
  ].map((t) => t.toLowerCase()),
);

/** First LocalBusiness (or subtype) @type in the list, if any. */
export function localBusinessType(types: string[]): string | undefined {
  return types.find((t) => LOCAL_BUSINESS_TYPES.has(t.toLowerCase()));
}

/** Recursively collect every @type value (handles @graph + nesting). */
function collectTypes(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 12 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectTypes(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const t = obj["@type"];
    if (typeof t === "string") out.add(t);
    else if (Array.isArray(t)) {
      for (const item of t) if (typeof item === "string") out.add(item);
    }
    for (const key of Object.keys(obj)) {
      if (key === "@type") continue;
      collectTypes(obj[key], out, depth + 1);
    }
  }
}

/** Extract + leniently parse every application/ld+json block in the HTML. */
export function extractJsonLdTypes(html: string): string[] {
  const types = new Set<string>();
  const re = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (!/application\/ld\+json/i.test(m[0].slice(0, m[0].indexOf(">")))) continue;
    const body = m[1].trim();
    if (!body) continue;
    try {
      collectTypes(JSON.parse(body), types);
    } catch {
      // Malformed block — skip it, keep going (lenient by design).
    }
  }
  return [...types];
}

async function checkStructuredData(
  domain: string,
  fetchImpl: ReadinessFetcher,
): Promise<AiReadiness["structuredData"]> {
  const res = await fetchFromDomain(domain, "/", fetchImpl);
  if (res.kind !== "ok") {
    if (res.status === 401 || res.status === 403) {
      return {
        status: "protected",
        schemaTypes: [],
        note: `bot defense blocked our read of the homepage (HTTP ${res.status}) — couldn't check structured data; the same layer may block AI crawlers`,
      };
    }
    return { status: "unknown", schemaTypes: [], note: "homepage could not be fetched" };
  }
  const types = extractJsonLdTypes(res.text);
  if (types.length === 0) {
    return { status: "no_schema", schemaTypes: [], note: "no parseable JSON-LD structured data on the homepage" };
  }
  const local = localBusinessType(types);
  if (local) {
    return { status: "local_schema", schemaTypes: types, note: `${local} schema declares the business type` };
  }
  return {
    status: "other_schema",
    schemaTypes: types,
    note: `JSON-LD found (${types.slice(0, 3).join(", ")}${types.length > 3 ? "…" : ""}) but no business type declared`,
  };
}

// ─── Check 3: llms.txt ──────────────────────────────────────────────────────

// Option-A framing (2026-12-27): opportunity + attached solution, never
// "unproven" — see Snapshot/email copy. We create one in every Initial Audit.
const LLMS_NOTE = "an easy early win few businesses have — we create one as part of every Initial Audit";

async function checkLlmsTxt(
  domain: string,
  fetchImpl: ReadinessFetcher,
): Promise<AiReadiness["llmsTxt"]> {
  const res = await fetchFromDomain(domain, "/llms.txt", fetchImpl);
  if (res.kind === "network_error") {
    return { status: "unknown", note: `llms.txt could not be fetched — ${LLMS_NOTE}` };
  }
  if (res.kind === "ok" && res.text.trim().length > 50) {
    return { status: "present", note: `llms.txt found — ${LLMS_NOTE}` };
  }
  if (res.kind === "http_error") {
    return { status: "missing", note: `no llms.txt — ${LLMS_NOTE}` };
  }
  return { status: "missing", note: `no llms.txt — ${LLMS_NOTE}` };
}

// ─── Orchestrator ───────────────────────────────────────────────────────────

/**
 * Run all three AI-readiness checks against the visitor's domain.
 * NEVER throws — every failure path degrades to `unknown`.
 */
export async function checkAiReadiness(
  domain: string,
  opts: { fetchImpl?: ReadinessFetcher } = {},
): Promise<AiReadiness> {
  const fetchImpl = (opts.fetchImpl ?? (fetch as unknown as ReadinessFetcher));
  const checkedAt = new Date().toISOString();
  if (!isFetchableHost(domain)) {
    return {
      robotsTxt: { status: "unknown", blockedBots: [], note: "domain not fetchable" },
      structuredData: { status: "unknown", schemaTypes: [], note: "domain not fetchable" },
      llmsTxt: { status: "unknown", note: "domain not fetchable" },
      checkedAt,
    };
  }
  const [robotsTxt, structuredData, llmsTxt] = await Promise.all([
    checkRobotsTxt(domain, fetchImpl).catch((): AiReadiness["robotsTxt"] => ({
      status: "unknown", blockedBots: [], note: "check failed",
    })),
    checkStructuredData(domain, fetchImpl).catch((): AiReadiness["structuredData"] => ({
      status: "unknown", schemaTypes: [], note: "check failed",
    })),
    checkLlmsTxt(domain, fetchImpl).catch((): AiReadiness["llmsTxt"] => ({
      status: "unknown", note: "check failed",
    })),
  ]);
  return { robotsTxt, structuredData, llmsTxt, checkedAt };
}
