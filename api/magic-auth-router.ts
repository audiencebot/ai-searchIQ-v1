import { z } from "zod";
import * as cookie from "cookie";
import { eq, and, gte, sql } from "drizzle-orm";
import { createRouter, publicQuery } from "./middleware";
import { getDb } from "./queries/connection";
import { loginTokens, tenantMembers, clientContacts, tenants } from "@db/schema";
import { findUserByUnionId, upsertUser } from "./queries/users";
import { signSessionToken } from "./kimi/session";
import { getSessionCookieOptions } from "./lib/cookies";
import { Session } from "@contracts/constants";
import { sendEmail, magicLinkEmail } from "./services/email";
import { env } from "./lib/env";
import crypto from "node:crypto";

// ─── Rate limiting (in-memory for IP; DB-backed for email) ──────────────────

const ipLimitMap = new Map<string, { count: number; resetAt: number }>();

function checkIpLimit(ip: string): boolean {
  const now = Date.now();
  const entry = ipLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    ipLimitMap.set(ip, { count: 1, resetAt: now + 60 * 60 * 1000 });
    return true;
  }
  if (entry.count >= 20) return false;
  entry.count++;
  return true;
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function generateToken(): string {
  return `asiq_ml_${crypto.randomBytes(24).toString("hex")}`;
}

function getAppOrigin(req: Request): string {
  const configured = process.env.APP_ORIGIN;
  if (configured) return configured;
  const origin = req.headers.get("origin");
  if (origin) return origin;
  const host = req.headers.get("host");
  const protocol = host?.startsWith("localhost:") ? "http" : "https";
  return `${protocol}://${host ?? "aisearchiq.net"}`;
}

// ─── Router ─────────────────────────────────────────────────────────────────

export const magicAuthRouter = createRouter({
  requestMagicLink: publicQuery
    .input(z.object({ email: z.string().email().max(320) }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const email = input.email.toLowerCase().trim();
      const ip = ctx.req.headers.get("x-forwarded-for") ??
        ctx.req.headers.get("x-real-ip") ??
        "unknown";

      // ── Rate limits (enforced but never revealed) ──
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      const emailCount = await db
        .select({ count: sql<number>`count(*)` })
        .from(loginTokens)
        .where(
          and(
            eq(loginTokens.email, email),
            gte(loginTokens.createdAt, oneHourAgo),
          ),
        );
      const emailHits = Number(emailCount[0]?.count ?? 0);

      const ipAllowed = checkIpLimit(ip);

      if (emailHits >= 5 || !ipAllowed) {
        // Silently swallow — do not reveal rate-limit status.
        if (process.env.MAGIC_LINK_DEBUG === "1") {
          console.log(`[magic-link] Rate limit hit for ${email} (email=${emailHits}, ip=${ip})`);
        }
        return { ok: true };
      }

      // ── Resolve target: staff → owner; contact → tenant; else silent ──
      const staffEmail = process.env.STAFF_NOTIFY_EMAIL || "hello@aisearchiq.net";
      let tenantId: number | null = null;

      if (email === staffEmail.toLowerCase()) {
        // Staff user — no tenant association needed.
        tenantId = null;
      } else {
        const contact = await db.query.clientContacts.findFirst({
          where: eq(clientContacts.email, email),
        });
        if (!contact) {
          // Unknown email — silently ok, no row, no email.
          return { ok: true };
        }
        tenantId = contact.tenantId;
      }

      // ── Invalidate prior unused tokens for this email ──
      await db
        .update(loginTokens)
        .set({ usedAt: new Date() })
        .where(
          and(
            eq(loginTokens.email, email),
            sql`${loginTokens.usedAt} IS NULL`,
            gte(loginTokens.expiresAt, new Date()),
          ),
        );

      // ── Generate and store token ──
      const rawToken = generateToken();
      const tokenHash = hashToken(rawToken);
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

      await db
        .insert(loginTokens)
        .values({
          email,
          tokenHash,
          tenantId,
          expiresAt,
        });

      // ── Send email ──
      const appOrigin = getAppOrigin(ctx.req);
      const verifyUrl = `${appOrigin}/auth/verify?token=${rawToken}`;
      const { subject, html } = magicLinkEmail({ verifyUrl });

      // For email_log we need a tenantId. Use the resolved tenant, or 0 fallback.
      // Since email_log has a FK to tenants, we need a valid tenantId.
      // For staff emails, we use a sentinel — but that violates FK.
      // Instead, find the first tenant for logging, or skip log for staff.
      let logTenantId = tenantId;
      if (!logTenantId) {
        const firstTenant = await db.query.tenants.findFirst({
          orderBy: sql`${tenants.id} ASC`,
        });
        logTenantId = firstTenant?.id ?? 1;
      }

      await sendEmail({
        to: email,
        subject,
        html,
        tenantId: logTenantId,
        reportId: null,
      });

      if (process.env.MAGIC_LINK_DEBUG === "1") {
        return { ok: true, _debug_token: rawToken };
      }
      return { ok: true };
    }),

  verifyMagicLink: publicQuery
    .input(z.object({ token: z.string().min(1) }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const tokenHash = hashToken(input.token);

      const tokenRow = await db.query.loginTokens.findFirst({
        where: eq(loginTokens.tokenHash, tokenHash),
      });

      if (!tokenRow) {
        return { ok: false, error: "invalid_or_expired" };
      }

      if (tokenRow.usedAt) {
        return { ok: false, error: "invalid_or_expired" };
      }

      if (new Date() > tokenRow.expiresAt) {
        return { ok: false, error: "invalid_or_expired" };
      }

      // ── Mark used BEFORE issuing session (race protection) ──
      await db
        .update(loginTokens)
        .set({ usedAt: new Date() })
        .where(eq(loginTokens.id, tokenRow.id));

      // ── Resolve / create user ──
      const staffEmail = process.env.STAFF_NOTIFY_EMAIL || "hello@aisearchiq.net";
      let unionId: string;

      if (tokenRow.email.toLowerCase() === staffEmail.toLowerCase()) {
        // Staff — use owner unionId
        unionId = env.ownerUnionId;
        if (!unionId) {
          return { ok: false, error: "invalid_or_expired" };
        }
        const owner = await findUserByUnionId(unionId);
        if (!owner) {
          return { ok: false, error: "invalid_or_expired" };
        }
        // Update lastSignInAt
        await upsertUser({
          unionId,
          name: owner.name,
          email: owner.email ?? tokenRow.email,
          lastSignInAt: new Date(),
        });
      } else {
        // Contact — find-or-create user with email:<email> unionId
        unionId = `email:${tokenRow.email.toLowerCase()}`;
        const existing = await findUserByUnionId(unionId);
        if (existing) {
          await upsertUser({
            unionId,
            name: existing.name,
            email: tokenRow.email.toLowerCase(),
            lastSignInAt: new Date(),
          });
        } else {
          await upsertUser({
            unionId,
            email: tokenRow.email.toLowerCase(),
            lastSignInAt: new Date(),
          });
        }

        // Ensure tenant membership
        if (tokenRow.tenantId) {
          const user = await findUserByUnionId(unionId);
          if (user) {
            // Check existing membership
            const existingMember = await db.query.tenantMembers.findFirst({
              where: and(
                eq(tenantMembers.userId, user.id),
                eq(tenantMembers.tenantId, tokenRow.tenantId),
              ),
            });
            if (!existingMember) {
              await db.insert(tenantMembers).values({
                userId: user.id,
                tenantId: tokenRow.tenantId,
                role: "member",
              });
            }
          }
        }
      }

      // ── Mint session cookie exactly like Kimi auth does ──
      const sessionToken = await signSessionToken({
        unionId,
        clientId: env.appId,
      });

      const cookieOpts = getSessionCookieOptions(ctx.req.headers);
      ctx.resHeaders.append(
        "set-cookie",
        cookie.serialize(Session.cookieName, sessionToken, {
          httpOnly: cookieOpts.httpOnly,
          path: cookieOpts.path,
          sameSite: cookieOpts.sameSite?.toLowerCase() as "lax" | "none",
          secure: cookieOpts.secure,
          maxAge: Session.maxAgeMs / 1000,
        }),
      );

      return { ok: true, redirect: "/app" };
    }),
});
