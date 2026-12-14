/**
 * Smoke test for magic-link sign-in.
 *
 * Run:   MAGIC_LINK_DEBUG=1 npx tsx scripts/smoke-magic-auth.ts
 *
 * Tests against the LIVE DB. Uses example.com addresses so no real emails are sent.
 * Cleans up all scratch rows/users/memberships after each test.
 */
import "dotenv/config";
import { eq, and, sql } from "drizzle-orm";
import {
  users,
  tenants,
  tenantMembers,
  clientContacts,
  loginTokens,
} from "@db/schema";
import { appRouter } from "../api/router";
import { getDb } from "../api/queries/connection";
import { findUserByUnionId } from "../api/queries/users";
import { verifySessionToken } from "../api/kimi/session";
import crypto from "node:crypto";

const db = getDb();
const ts = Date.now();
const scratchEmail = `magic-smoke-${ts}@example.com`;
let pass = 0;
let fail = 0;

function assert(cond: boolean, msg: string) {
  if (cond) {
    pass++;
    console.log(`  PASS: ${msg}`);
  } else {
    fail++;
    console.error(`  FAIL: ${msg}`);
  }
}

function publicCaller() {
  return appRouter.createCaller({
    req: new Request("http://localhost/api/trpc"),
    resHeaders: new Headers(),
  });
}

async function cleanup() {
  // Delete scratch user
  const scratchUser = await findUserByUnionId(`email:${scratchEmail.toLowerCase()}`);
  if (scratchUser) {
    await db.delete(tenantMembers).where(eq(tenantMembers.userId, scratchUser.id));
    await db.delete(users).where(eq(users.id, scratchUser.id));
  }
  // Delete scratch contact
  await db.delete(clientContacts).where(eq(clientContacts.email, scratchEmail));
  // Delete scratch tenant
  const scratchTenant = await db.query.tenants.findFirst({
    where: eq(tenants.name, `Smoke Tenant ${ts}`),
  });
  if (scratchTenant) {
    await db.delete(tenantMembers).where(eq(tenantMembers.tenantId, scratchTenant.id));
    await db.delete(clientContacts).where(eq(clientContacts.tenantId, scratchTenant.id));
    await db.delete(loginTokens).where(eq(loginTokens.tenantId, scratchTenant.id));
    // email_log has FK to tenants — delete those rows first
    const { emailLog } = await import("@db/schema");
    await db.delete(emailLog).where(eq(emailLog.tenantId, scratchTenant.id));
    await db.delete(tenants).where(eq(tenants.id, scratchTenant.id));
  }
  // Delete any leftover login tokens for scratch email
  await db.delete(loginTokens).where(eq(loginTokens.email, scratchEmail));
}

async function main() {
  console.log("Magic-link smoke test\n");
  await cleanup();

  // Ensure MAGIC_LINK_DEBUG is set for token capture
  const hadDebug = process.env.MAGIC_LINK_DEBUG;
  process.env.MAGIC_LINK_DEBUG = "1";

  // ── 1. Create a scratch tenant + contact ──
  console.log("1. Creating scratch tenant + contact…");
  const [{ id: tenantId }] = await db
    .insert(tenants)
    .values({
      name: `Smoke Tenant ${ts}`,
      industry: "Testing",
      websiteUrl: `https://smoke-${ts}.example.com`,
      plan: "report",
    })
    .$returningId();

  await db.insert(clientContacts).values({
    tenantId,
    name: "Smoke Contact",
    email: scratchEmail,
    role: "primary",
  });
  console.log(`   tenantId=${tenantId}`);

  // ── 2. Request magic link (debug mode returns raw token) ──
  console.log("\n2. Requesting magic link…");
  const caller = publicCaller();
  const requestResult = await caller.magicAuth.requestMagicLink({ email: scratchEmail });
  assert(requestResult.ok === true, "requestMagicLink returns ok:true");
  const rawToken = (requestResult as any)._debug_token as string | undefined;
  assert(!!rawToken && rawToken.startsWith("asiq_ml_"), "debug token returned and well-formed");

  // ── 3. Verify token → session cookie ──
  console.log("\n3. Verifying magic link…");
  const resHeaders = new Headers();
  const verifyResult = await appRouter.createCaller({
    req: new Request("http://localhost/api/trpc"),
    resHeaders,
  }).magicAuth.verifyMagicLink({ token: rawToken! });

  assert(verifyResult.ok === true, "verifyMagicLink returns ok:true");
  assert(verifyResult.redirect === "/app", "redirect target is /app");

  // Extract and validate session cookie from resHeaders
  const setCookie = resHeaders.get("set-cookie") ?? "";
  assert(setCookie.includes("kimi_sid="), "session cookie set (kimi_sid)");
  const cookieMatch = setCookie.match(/kimi_sid=([^;]+)/);
  const sessionToken = cookieMatch ? cookieMatch[1] : "";
  const sessionPayload = await verifySessionToken(sessionToken);
  assert(!!sessionPayload, "session JWT verifies");
  assert(sessionPayload?.unionId === `email:${scratchEmail.toLowerCase()}`, "session unionId matches email:<email>");

  // ── 4. User created + membership exists ──
  console.log("\n4. Checking user + membership…");
  const user = await findUserByUnionId(`email:${scratchEmail.toLowerCase()}`);
  assert(!!user, "user created with email:<email> unionId");
  assert(user?.email === scratchEmail.toLowerCase(), "user email matches");

  const membership = await db.query.tenantMembers.findFirst({
    where: and(eq(tenantMembers.userId, user!.id), eq(tenantMembers.tenantId, tenantId)),
  });
  assert(!!membership, "tenant membership created");
  assert(membership?.role === "member", "membership role is 'member'");

  // ── 5. Single-use: second verify fails ──
  console.log("\n5. Single-use enforcement…");
  const secondResult = await publicCaller().magicAuth.verifyMagicLink({ token: rawToken! });
  assert(secondResult.ok === false, "second verify fails");
  assert(secondResult.error === "invalid_or_expired", "second verify error is 'invalid_or_expired'");

  // ── 6. Expired token fails ──
  console.log("\n6. Expired token rejection…");
  const expiredToken = `asiq_ml_${crypto.randomBytes(24).toString("hex")}`;
  const expiredHash = crypto.createHash("sha256").update(expiredToken).digest("hex");
  await db.insert(loginTokens).values({
    email: scratchEmail,
    tokenHash: expiredHash,
    tenantId,
    expiresAt: new Date(Date.now() - 60 * 60 * 1000), // 1 hour ago
  });
  const expiredResult = await publicCaller().magicAuth.verifyMagicLink({ token: expiredToken });
  assert(expiredResult.ok === false, "expired token verify fails");

  // ── 7. Unknown email returns ok:true with no token row ──
  console.log("\n7. Unknown email silence…");
  const unknownEmail = `unknown-${ts}@example.com`;
  const unknownResult = await publicCaller().magicAuth.requestMagicLink({ email: unknownEmail });
  assert(unknownResult.ok === true, "unknown email returns ok:true");
  const unknownTokens = await db
    .select({ count: sql<number>`count(*)` })
    .from(loginTokens)
    .where(eq(loginTokens.email, unknownEmail));
  assert(Number(unknownTokens[0]?.count) === 0, "no token row for unknown email");

  // ── 8. Rate limit trips after 5 ──
  console.log("\n8. Rate limiting…");
  const rateEmail = `rate-${ts}@example.com`;
  // Seed 5 tokens in the last hour
  for (let i = 0; i < 5; i++) {
    const t = `asiq_ml_${crypto.randomBytes(24).toString("hex")}`;
    const h = crypto.createHash("sha256").update(t).digest("hex");
    await db.insert(loginTokens).values({
      email: rateEmail,
      tokenHash: h,
      tenantId,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });
  }
  const rateResult = await publicCaller().magicAuth.requestMagicLink({ email: rateEmail });
  assert(rateResult.ok === true, "rate-limited request still returns ok:true");
  const rateCount = await db
    .select({ count: sql<number>`count(*)` })
    .from(loginTokens)
    .where(eq(loginTokens.email, rateEmail));
  assert(Number(rateCount[0]?.count) === 5, "no 6th token created (rate limit enforced)");

  // ── Cleanup ──
  console.log("\n9. Cleaning up…");
  await cleanup();
  // Clean up rate-limit tokens
  await db.delete(loginTokens).where(eq(loginTokens.email, rateEmail));
  // Clean up unknown email tokens (should be none)
  await db.delete(loginTokens).where(eq(loginTokens.email, unknownEmail));
  // Clean up expired token
  await db.delete(loginTokens).where(eq(loginTokens.tokenHash, expiredHash));

  // Restore MAGIC_LINK_DEBUG
  if (hadDebug === undefined) delete process.env.MAGIC_LINK_DEBUG;
  else process.env.MAGIC_LINK_DEBUG = hadDebug;

  console.log(`\nResults: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
