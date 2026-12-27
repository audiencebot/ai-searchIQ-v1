/**
 * Offline smoke test for the GSC generativeAi scope service (no live Google
 * API calls — fetch is mocked). Run: npx tsx scripts/smoke-gsc-ai.ts
 *
 * Covers:
 *   (a) normal rows (no `position` field) → parsed correctly
 *   (b) empty/missing rows array → empty result, not an error
 *   (c) dimension allowlist rejects "query" / "searchAppearance" before any fetch
 *   (d) startDate earlier than 2026-05-18 → clamped to the history floor
 */

let failures = 0;
const ok = (cond: boolean, label: string) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
};

// ─── Fetch mock ──────────────────────────────────────────────────────────────

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

const captured: CapturedRequest[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: { rows: [] } };

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  captured.push({
    url: String(input),
    body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
  });
  return new Response(JSON.stringify(nextResponse.body), {
    status: nextResponse.status,
    headers: { "Content-Type": "application/json" },
  });
}) as typeof fetch;

const TOKEN = { service: "gsc" as const, accessToken: "smoke-token" };
const SITE = "https://northwindadvisory.com/";

async function main() {
  const {
    GSC_GENERATIVE_AI_SINCE,
    GoogleApiError,
    clampGenerativeAiStartDate,
    gscGenerativeAiQuery,
  } = await import("../api/services/google");

  ok(
    GSC_GENERATIVE_AI_SINCE === "2026-05-18",
    `history floor constant = ${GSC_GENERATIVE_AI_SINCE}`,
  );

  // (a) Normal rows — generativeAi rows carry no `position`.
  nextResponse = {
    status: 200,
    body: {
      rows: [
        { keys: ["2026-07-10"], clicks: 12, impressions: 340, ctr: 0.0353 },
        { keys: ["2026-07-11"], clicks: 9, impressions: 298, ctr: 0.0302 },
      ],
    },
  };
  const rows = await gscGenerativeAiQuery(TOKEN, SITE, "2026-07-01", "2026-07-14", ["date"]);
  ok(rows.length === 2, `normal: 2 rows parsed (${rows.length})`);
  ok(
    rows[0]?.clicks === 12 && rows[0]?.impressions === 340 && rows[0]?.ctr === 0.0353,
    "normal: clicks/impressions/ctr parsed",
  );
  ok(rows[0]?.keys[0] === "2026-07-10", "normal: date key parsed");
  ok(!("position" in (rows[0] ?? {})), "normal: no position field on parsed rows");

  const req = captured.at(-1);
  ok(
    req?.url ===
      `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(SITE)}/searchanalytics/query`,
    "normal: same searchanalytics/query endpoint as gscQuery",
  );
  ok(req?.body.scope === "generativeAi", "normal: scope=generativeAi sent");
  ok(req?.body.type === "web", "normal: type=web sent");
  ok(
    JSON.stringify(req?.body.dimensions) === JSON.stringify(["date"]),
    "normal: dimensions sent",
  );
  ok(req?.body.startDate === "2026-07-01", "normal: startDate untouched when after floor");

  // rowLimit only sent when provided.
  await gscGenerativeAiQuery(TOKEN, SITE, "2026-07-01", "2026-07-14", ["page"], 25);
  ok(captured.at(-1)?.body.rowLimit === 25, "normal: rowLimit 25 sent for page query");
  await gscGenerativeAiQuery(TOKEN, SITE, "2026-07-01", "2026-07-14", ["device"]);
  ok(
    captured.at(-1)?.body.rowLimit === undefined,
    "normal: rowLimit omitted when not provided",
  );

  // (b) Empty rows / missing rows array → empty result, not an error.
  nextResponse = { status: 200, body: { rows: [] } };
  const empty = await gscGenerativeAiQuery(TOKEN, SITE, "2026-07-01", "2026-07-14", ["date"]);
  ok(empty.length === 0, "empty: rows: [] → empty array");
  nextResponse = { status: 200, body: {} };
  const missing = await gscGenerativeAiQuery(TOKEN, SITE, "2026-07-01", "2026-07-14", ["date"]);
  ok(missing.length === 0, "empty: missing rows key → empty array (no AI impressions)");

  // (c) Dimension allowlist — "query"/"searchAppearance" rejected before fetch.
  const before = captured.length;
  for (const bad of ["query", "searchAppearance"]) {
    try {
      await gscGenerativeAiQuery(TOKEN, SITE, "2026-07-01", "2026-07-14", [bad]);
      ok(false, `allowlist: "${bad}" should throw`);
    } catch (err) {
      ok(
        err instanceof GoogleApiError && err.statusCode === 400,
        `allowlist: "${bad}" rejected with GoogleApiError(400)`,
      );
    }
  }
  ok(captured.length === before, "allowlist: rejected dimensions never reach fetch");
  for (const good of ["date", "page", "country", "device"]) {
    nextResponse = { status: 200, body: { rows: [] } };
    await gscGenerativeAiQuery(TOKEN, SITE, "2026-07-01", "2026-07-14", [good]);
  }
  ok(true, "allowlist: date/page/country/device all accepted");

  // (d) startDate clamp — earlier than 2026-05-18 clamps up to the floor.
  ok(
    clampGenerativeAiStartDate("2026-01-01") === "2026-05-18",
    "clamp: 2026-01-01 → 2026-05-18",
  );
  ok(
    clampGenerativeAiStartDate("2026-06-01") === "2026-06-01",
    "clamp: 2026-06-01 unchanged",
  );
  nextResponse = { status: 200, body: { rows: [] } };
  await gscGenerativeAiQuery(TOKEN, SITE, "2026-01-01", "2026-07-14", ["date"]);
  ok(
    captured.at(-1)?.body.startDate === "2026-05-18",
    `clamp: request startDate = ${String(captured.at(-1)?.body.startDate)}`,
  );

  // Bonus: HTTP 400 from Google (bad property) surfaces as GoogleApiError.
  nextResponse = { status: 400, body: { error: { message: "Invalid property" } } };
  try {
    await gscGenerativeAiQuery(TOKEN, SITE, "2026-07-01", "2026-07-14", ["date"]);
    ok(false, "api error: HTTP 400 should throw");
  } catch (err) {
    ok(
      err instanceof GoogleApiError && err.statusCode === 400,
      "api error: Google HTTP 400 → GoogleApiError(400) for the router to degrade",
    );
  }

  finish();
}

function finish(): never {
  if (failures) {
    console.error(`\n${failures} smoke check(s) FAILED`);
    process.exit(1);
  }
  console.log("\nAll smoke checks passed.");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
