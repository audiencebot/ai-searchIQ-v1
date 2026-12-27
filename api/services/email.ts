import { emailLog, tenants } from "@db/schema";
import type { AiReadiness, EmailLogEntry } from "@db/schema";
import { eq } from "drizzle-orm";
import { PLAN_LABELS, type PlanTier } from "@contracts/constants";
import { getDb } from "../queries/connection";
import { localBusinessType } from "./readiness";

/**
 * Transactional email via the Resend HTTP API (client-management-plan.md §5).
 *
 * Plain fetch, no SDK. Every send attempt is written to `email_log` —
 * including the not-configured case — so HQ always has delivery proof.
 * This service NEVER throws: callers get `{ ok, entry }` and HQ surfaces
 * failures with a Resend button.
 */

const RESEND_API_URL = "https://api.resend.com/emails";
const DEFAULT_FROM = "AI Search IQ <reports@aisearchiq.net>";

// ─── API key (lazy singleton) ────────────────────────────────────────────────

let apiKey: string | null | undefined;

function getApiKey(): string | null {
  if (apiKey === undefined) {
    const key = process.env.RESEND_API_KEY ?? "";
    apiKey = key || null;
  }
  return apiKey;
}

/** True when the RESEND_API_KEY env var is present. */
export function isEmailConfigured(): boolean {
  return getApiKey() !== null;
}

/** Sender identity (env-overridable; never a secret). */
export function emailFrom(): string {
  return process.env.EMAIL_FROM || DEFAULT_FROM;
}

/** Staff notification inbox (Phase 1.5) — payment & review alerts. */
export function staffNotifyEmail(): string {
  return process.env.STAFF_NOTIFY_EMAIL || "hello@aisearchiq.net";
}

// ─── sendEmail ───────────────────────────────────────────────────────────────

/** File attachment for the Resend API. Base64-encoding happens in the
 * caller — this service stays transport-only. */
export interface EmailAttachment {
  filename: string;
  contentBase64: string;
}

export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  tenantId: number;
  reportId?: number | null;
  attachments?: EmailAttachment[];
}

export interface SendEmailResult {
  ok: boolean;
  entry: EmailLogEntry;
}

const resendResponseSchema = (raw: unknown): { id?: string } =>
  typeof raw === "object" && raw !== null ? (raw as { id?: string }) : {};

export interface ResendPostResult {
  ok: boolean;
  status: number;
  id?: string;
  /** Trimmed provider error body (for the email_log error column). */
  errorBody: string;
  /** True when Resend rejected the request WITH attachments and the send was
   * retried (and completed) without them — the attachment was dropped. */
  attachmentsDropped: boolean;
}

/**
 * One POST to the Resend API. When attachments are present and Resend
 * rejects the request (definitive HTTP error — never on network failure,
 * which could double-send), retries once WITHOUT attachments so the report
 * email still lands; the fallback is logged. Exported for smokes (mocked
 * fetch, no DB). Never throws for HTTP errors; network errors propagate to
 * the caller's try/catch.
 */
export async function postToResend(args: {
  to: string;
  subject: string;
  html: string;
  attachments?: EmailAttachment[];
}): Promise<ResendPostResult> {
  const attachments = args.attachments?.length
    ? args.attachments.map((a) => ({
        filename: a.filename,
        content: a.contentBase64,
      }))
    : undefined;
  const post = (withAttachments: boolean) =>
    fetch(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${getApiKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: emailFrom(),
        to: [args.to],
        subject: args.subject,
        html: args.html,
        ...(withAttachments && attachments ? { attachments } : {}),
      }),
      signal: AbortSignal.timeout(30_000),
    });
  let res = await post(true);
  let attachmentsDropped = false;
  if (!res.ok && attachments) {
    const rejected = JSON.stringify(await res.json().catch(() => ({}))).slice(0, 300);
    console.warn(
      `[email] Resend rejected attachments (HTTP ${res.status}: ${rejected}) — retrying without attachments`,
    );
    attachmentsDropped = true;
    res = await post(false);
  }
  const body = resendResponseSchema(await res.json().catch(() => ({})));
  return {
    ok: res.ok,
    status: res.status,
    id: body.id,
    errorBody: JSON.stringify(body).slice(0, 500),
    attachmentsDropped,
  };
}

/**
 * Send one email and ALWAYS log the outcome in `email_log`:
 *  - success → status 'sent' + providerMessageId + sentAt
 *  - Resend error → status 'failed' + error
 *  - missing key → status 'pending' + error 'RESEND_API_KEY not configured'
 * Never throws.
 */
export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const db = getDb();
  const logBase = {
    tenantId: input.tenantId,
    reportId: input.reportId ?? null,
    toEmail: input.to,
    subject: input.subject,
  };

  const key = getApiKey();
  if (!key) {
    const [entry] = await db
      .insert(emailLog)
      .values({ ...logBase, status: "pending", error: "RESEND_API_KEY not configured" })
      .$returningId();
    const row = await db.query.emailLog.findFirst({
      where: (t, { eq }) => eq(t.id, entry.id),
    });
    return { ok: false, entry: row as EmailLogEntry };
  }

  try {
    const result = await postToResend({
      to: input.to,
      subject: input.subject,
      html: input.html,
      attachments: input.attachments,
    });
    if (!result.ok) {
      const error = `Resend HTTP ${result.status}: ${result.errorBody}${
        result.attachmentsDropped ? " (retried without attachments)" : ""
      }`;
      const [inserted] = await db
        .insert(emailLog)
        .values({ ...logBase, status: "failed", error })
        .$returningId();
      const row = await db.query.emailLog.findFirst({
        where: (t, { eq }) => eq(t.id, inserted.id),
      });
      return { ok: false, entry: row as EmailLogEntry };
    }
    if (result.attachmentsDropped) {
      console.warn(
        `[email] report email to ${input.to} sent WITHOUT attachments (Resend rejected them) — deliver the llms.txt manually`,
      );
    }
    const [inserted] = await db
      .insert(emailLog)
      .values({
        ...logBase,
        status: "sent",
        providerMessageId: result.id ?? null,
        sentAt: new Date(),
      })
      .$returningId();
    const row = await db.query.emailLog.findFirst({
      where: (t, { eq }) => eq(t.id, inserted.id),
    });
    return { ok: true, entry: row as EmailLogEntry };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const [inserted] = await db
      .insert(emailLog)
      .values({ ...logBase, status: "failed", error: error.slice(0, 2000) })
      .$returningId();
    const row = await db.query.emailLog.findFirst({
      where: (t, { eq }) => eq(t.id, inserted.id),
    });
    return { ok: false, entry: row as EmailLogEntry };
  }
}

// ─── Branded HTML templates (navy/icy palette, 2px radius feel) ─────────────

const NAVY = "#07161D";
const NAVY_2 = "#0B1A21";
const INK = "#10242D";
const ICY = "#BDEAFF";
const SIGNAL = "#83D6FA";
const EDITORIAL = "#3289AE";
const CLOUD = "#F8FBFC";

function shell(content: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background-color:${CLOUD};font-family:Inter,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;padding:32px 16px;">
    <div style="background-color:${NAVY};border-radius:2px;padding:20px 28px;">
      <span style="color:#FFFFFF;font-size:15px;letter-spacing:0.02em;">AI Search <span style="color:${SIGNAL};">IQ</span></span>
    </div>
    <div style="background-color:#FFFFFF;border:1px solid ${ICY};border-top:none;border-radius:2px;padding:32px 28px;">
      ${content}
    </div>
    <p style="color:${INK};opacity:0.55;font-size:11px;line-height:1.6;padding:16px 8px 0;margin:0;">
      AI Search IQ · AI search visibility, measured and improved.<br>
      You received this because you are a registered contact for an AI Search IQ client workspace.
    </p>
  </div>
</body>
</html>`;
}

function button(href: string, label: string): string {
  return `<a href="${href}" style="display:inline-block;background-color:${EDITORIAL};color:#FFFFFF;text-decoration:none;font-size:13px;padding:11px 22px;border-radius:2px;margin-top:8px;">${label}</a>`;
}

/** Onboarding invite → public tokenized connect page (plan §4 step 4). */
export function inviteEmail(args: { clientName: string; inviteUrl: string }): {
  subject: string;
  html: string;
} {
  const html = shell(`
    <h1 style="color:${NAVY};font-size:20px;font-weight:600;margin:0 0 16px;">Welcome to AI Search IQ</h1>
    <p style="color:${INK};font-size:14px;line-height:1.7;margin:0 0 12px;">
      We're setting up <strong>${args.clientName}</strong> for AI search visibility reporting.
      To get started, we need read-only access to your Google services — granted by you through
      Google's official consent screen. We never ask for your password.
    </p>
    <p style="color:${INK};font-size:14px;line-height:1.7;margin:0 0 20px;">
      Click below to connect <strong>Search Console</strong>, <strong>Google Analytics 4</strong>,
      and <strong>Google Business Profile</strong>. It takes about two minutes.
    </p>
    ${button(args.inviteUrl, "Connect your Google services")}
    <p style="color:${NAVY_2};opacity:0.6;font-size:12px;line-height:1.6;margin:24px 0 0;">
      This link is unique to ${args.clientName} and expires in 7 days.<br>
      Or paste it into your browser: <span style="color:${EDITORIAL};word-break:break-all;">${args.inviteUrl}</span>
    </p>
  `);
  return {
    subject: `Connect ${args.clientName} to AI Search IQ (2 minutes, no password needed)`,
    html,
  };
}

/** Report-completed notification → portal link (plan §5). */
export function reportReadyEmail(args: {
  clientName: string;
  reportType: string;
  periodLabel: string;
  portalUrl: string;
  headlineScore?: number;
  /** Initial Audit (full document): short summary — score + top findings.
   * The email NEVER embeds the document; it links to the portal view. */
  auditSummary?: { score: number | null; findings: string[] };
  /** Initial Audit deliverable: the llms.txt file attached to this email. */
  llmsTxtAttached?: { domain: string };
}): { subject: string; html: string } {
  const escape = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const scoreValue =
    args.auditSummary !== undefined ? args.auditSummary.score : args.headlineScore;
  const scoreBlock =
    scoreValue !== undefined && scoreValue !== null
      ? `<div style="background-color:${CLOUD};border:1px solid ${ICY};border-radius:2px;padding:16px 20px;margin:0 0 20px;">
          <span style="color:${INK};font-size:11px;letter-spacing:0.08em;text-transform:uppercase;">Headline AI visibility score</span><br>
          <span style="color:${EDITORIAL};font-size:28px;font-weight:600;">${scoreValue}</span>
          <span style="color:${INK};font-size:13px;">/100</span>
        </div>`
      : "";
  const findingsBlock =
    args.auditSummary && args.auditSummary.findings.length > 0
      ? `<p style="color:${NAVY};font-size:13px;font-weight:600;margin:0 0 8px;">Top findings</p>
        <table style="width:100%;border-collapse:collapse;margin:0 0 20px;">
          ${args.auditSummary.findings
            .map(
              (f) => `<tr>
            <td style="padding:8px 12px;border-bottom:1px solid ${ICY};color:${INK};font-size:12px;line-height:1.6;">${escape(f)}</td>
          </tr>`,
            )
            .join("")}
        </table>`
      : "";
  const llmsTxtBlock = args.llmsTxtAttached
    ? `<div style="background-color:${CLOUD};border:1px solid ${ICY};border-radius:2px;padding:16px 20px;margin:0 0 20px;">
        <span style="color:${INK};font-size:11px;letter-spacing:0.08em;text-transform:uppercase;">Deliverable: your llms.txt</span><br>
        <span style="color:${INK};font-size:13px;line-height:1.7;">A file that introduces your business to AI assistants. It's attached; your web team places it at <strong>${args.llmsTxtAttached.domain}/llms.txt</strong> (we'll walk you through it on our call).</span>
      </div>`
    : "";
  const html = shell(`
    <h1 style="color:${NAVY};font-size:20px;font-weight:600;margin:0 0 16px;">Your ${args.reportType} is ready</h1>
    <p style="color:${INK};font-size:14px;line-height:1.7;margin:0 0 20px;">
      The <strong>${args.reportType}</strong> for <strong>${args.clientName}</strong>
      (${args.periodLabel}) has been completed and is available in your portal.
    </p>
    ${scoreBlock}
    ${findingsBlock}
    ${llmsTxtBlock}
    ${button(args.portalUrl, args.auditSummary ? "View your full audit report" : "View your report")}
  `);
  return {
    subject: `${args.clientName} — your ${args.reportType} (${args.periodLabel}) is ready`,
    html,
  };
}

// ─── Staff notifications (Phase 1.5) ─────────────────────────────────────────
// Internal alerts to the OWNER notification address. Like sendEmail, these
// NEVER throw — a failed staff ping must never block the onboarding flow.

/** Internal staff alert template (client name, plan, action line, HQ link). */
function staffAlertEmail(args: {
  headline: string;
  lines: string[];
  action: string;
  hqUrl: string;
}): { html: string } {
  const html = shell(`
    <h1 style="color:${NAVY};font-size:18px;font-weight:600;margin:0 0 14px;">${args.headline}</h1>
    ${args.lines
      .map(
        (l) =>
          `<p style="color:${INK};font-size:14px;line-height:1.7;margin:0 0 10px;">${l}</p>`,
      )
      .join("")}
    <p style="color:${NAVY_2};font-size:13px;line-height:1.6;margin:6px 0 14px;">
      <strong>Next step:</strong> ${args.action}
    </p>
    ${button(args.hqUrl, "Open in HQ")}
  `);
  return { html };
}

/**
 * Fired when a client's first Google connect flips the checklist to
 * awaiting_payment: ping staff so the $399 can be collected and the client
 * marked paid in HQ (charge-before-report gate).
 */
export async function notifyStaffGoogleConnected(
  tenantId: number,
  opts: { hqOrigin?: string } = {},
): Promise<{ ok: boolean }> {
  try {
    const db = getDb();
    const tenant = await db.query.tenants.findFirst({
      where: eq(tenants.id, tenantId),
    });
    if (!tenant) return { ok: false };
    const planLabel = PLAN_LABELS[(tenant.plan as PlanTier)] ?? tenant.plan;
    const hqUrl = `${opts.hqOrigin ?? ""}/admin/clients/${tenantId}`;
    const { html } = staffAlertEmail({
      headline: `Client connected Google — awaiting payment`,
      lines: [
        `<strong>${tenant.name}</strong> just connected their Google services.`,
        `Plan: <strong>${planLabel}</strong> · Website: ${tenant.websiteUrl}`,
      ],
      action: `Mark as paid in HQ once the $399 initial audit fee is received — the initial audit is gated until then.`,
      hqUrl,
    });
    const result = await sendEmail({
      to: staffNotifyEmail(),
      subject: "Client connected Google — awaiting payment",
      html,
      tenantId,
    });
    return { ok: result.ok };
  } catch (err) {
    console.error("[email] notifyStaffGoogleConnected failed:", err);
    return { ok: false };
  }
}

/** Magic-link sign-in email — single-use, 15-minute expiry. */
export function magicLinkEmail(args: {
  verifyUrl: string;
}): { subject: string; html: string } {
  const html = shell(`
    <h1 style="color:${NAVY};font-size:20px;font-weight:600;margin:0 0 16px;">Sign in to AI Search IQ</h1>
    <p style="color:${INK};font-size:14px;line-height:1.7;margin:0 0 20px;">
      Click the button below to sign in to your client portal. This link is single-use and expires in 15 minutes.
    </p>
    ${button(args.verifyUrl, "Sign in to AI Search IQ")}
    <p style="color:${NAVY_2};opacity:0.6;font-size:12px;line-height:1.6;margin:24px 0 0;">
      If you didn't request this sign-in link, you can safely ignore this email.<br>
      Or paste this URL into your browser: <span style="color:${EDITORIAL};word-break:break-all;">${args.verifyUrl}</span>
    </p>
  `);
  return {
    subject: "Your AI Search IQ sign-in link",
    html,
  };
}

/**
 * AI Readiness rows for the snapshot results email — 3 checks with a status
 * dot (green pass / amber warn / red fail / gray unknown) and the same
 * one-liner copy as the /snapshot results UI. llms.txt keeps its honest
 * framing: an emerging convention, not a proven visibility factor.
 */
function readinessEmailRows(
  r: AiReadiness,
  escape: (s: string) => string,
): string {
  const GREEN = "#1B7F4B";
  const AMBER = "#B0815B";
  const RED = "#B3261E";
  const GRAY = "#8A9BA3";

  const rows: { label: string; color: string; line: string }[] = [];

  // robots.txt AI-crawler rules
  if (r.robotsTxt.status === "blocked") {
    const n = r.robotsTxt.blockedBots.length;
    rows.push({
      label: "robots.txt",
      color: RED,
      line: `Your site blocks ${n} AI crawler${n === 1 ? "" : "s"} (${escape(r.robotsTxt.blockedBots.join(", "))}) — they can't cite what they can't read`,
    });
  } else if (r.robotsTxt.status === "allowed") {
    rows.push({ label: "robots.txt", color: GREEN, line: "AI crawlers can read your site" });
  } else if (r.robotsTxt.status === "no_robots_txt") {
    rows.push({ label: "robots.txt", color: GREEN, line: "No robots.txt — AI crawlers default to allowed" });
  } else if (r.robotsTxt.status === "protected") {
    rows.push({
      label: "robots.txt",
      color: AMBER,
      line: "Bot defense detected — your security layer blocks automated readers. It may also block AI crawlers, which means they can't cite what they can't see. Worth verifying with your web team.",
    });
  } else {
    rows.push({ label: "robots.txt", color: GRAY, line: "We couldn't check your robots.txt" });
  }

  // Homepage structured data (JSON-LD)
  if (r.structuredData.status === "local_schema") {
    const type = localBusinessType(r.structuredData.schemaTypes) ?? "LocalBusiness";
    rows.push({
      label: "Structured data",
      color: GREEN,
      line: `${escape(type)} schema found — AI systems can confirm what your business is`,
    });
  } else if (r.structuredData.status === "other_schema") {
    rows.push({
      label: "Structured data",
      color: AMBER,
      line: "Structured data exists but doesn't declare your business type",
    });
  } else if (r.structuredData.status === "no_schema") {
    rows.push({
      label: "Structured data",
      color: RED,
      line: "No structured business data found on your homepage",
    });
  } else if (r.structuredData.status === "protected") {
    rows.push({
      label: "Structured data",
      color: AMBER,
      line: "Bot defense blocked our read of your homepage — couldn't check structured data. The same defense may block AI crawlers.",
    });
  } else {
    rows.push({ label: "Structured data", color: GRAY, line: "We couldn't check your homepage structured data" });
  }

  // llms.txt — honest framing always (emerging convention, not a factor)
  if (r.llmsTxt.status === "present") {
    rows.push({ label: "llms.txt", color: GREEN, line: "llms.txt found" });
  } else if (r.llmsTxt.status === "missing") {
    rows.push({
      label: "llms.txt",
      color: GRAY,
      line: "No llms.txt yet — a simple file that introduces your business to AI assistants. Few businesses have one, which makes it an easy early win. We create one as part of every Initial Audit.",
    });
  } else {
    rows.push({
      label: "llms.txt",
      color: GRAY,
      line: "We couldn't check llms.txt — if it's missing, it's an easy early win. We create one as part of every Initial Audit.",
    });
  }

  return `<p style="color:${NAVY};font-size:13px;font-weight:600;margin:0 0 8px;">AI readiness — can AI systems read your site?</p>
    <table style="width:100%;border-collapse:collapse;margin:0 0 20px;">
      ${rows
        .map(
          (row) => `<tr>
        <td style="padding:8px 12px;border-bottom:1px solid ${ICY};width:16px;">
          <span style="display:inline-block;width:9px;height:9px;border-radius:50%;background-color:${row.color};"></span>
        </td>
        <td style="padding:8px 12px;border-bottom:1px solid ${ICY};color:${NAVY};font-size:12px;font-weight:600;white-space:nowrap;">${row.label}</td>
        <td style="padding:8px 12px;border-bottom:1px solid ${ICY};color:${INK};font-size:12px;">${row.line}</td>
      </tr>`,
        )
        .join("")}
    </table>`;
}

/**
 * Free AI Visibility Snapshot — full results email (sent after the email
 * gate on /snapshot). Includes every competitor Google cited plus the
 * "Book your full Initial Audit ($399)" mailto CTA.
 */
export function snapshotResultsEmail(args: {
  domain: string;
  categoryLabel: string;
  city: string | null;
  score: number | null;
  results: { query: string; aioPresent: boolean; cited: boolean }[];
  competitors: { domain: string; citedIn: number }[];
  /** true when AIOs existed, cited only Google-owned properties, and left
   * zero competitor domains — the local-market GBP story (2026-12-27). */
  googleKeptCitations?: boolean;
  /** AI Readiness checks from the run (absent for pre-feature leads). */
  readiness?: AiReadiness | null;
}): { subject: string; html: string } {
  const auditHref = `mailto:hello@aisearchiq.net?subject=${encodeURIComponent(
    `Initial Audit — ${args.domain}`,
  )}`;
  const escape = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const scoreBlock =
    args.score === null
      ? `<div style="background-color:${CLOUD};border:1px solid ${ICY};border-radius:2px;padding:16px 20px;margin:0 0 20px;">
          <span style="color:${INK};font-size:11px;letter-spacing:0.08em;text-transform:uppercase;">AI visibility score</span><br>
          <span style="color:${NAVY};font-size:15px;font-weight:600;">No AI Overviews in your space yet</span><br>
          <span style="color:${INK};font-size:13px;">First movers win — the businesses that get cited early keep the spot.</span>
        </div>`
      : `<div style="background-color:${CLOUD};border:1px solid ${ICY};border-radius:2px;padding:16px 20px;margin:0 0 20px;">
          <span style="color:${INK};font-size:11px;letter-spacing:0.08em;text-transform:uppercase;">AI visibility score</span><br>
          <span style="color:${EDITORIAL};font-size:28px;font-weight:600;">${args.score}</span>
          <span style="color:${INK};font-size:13px;">/100</span>
        </div>`;

  const queryRows = args.results
    .map((r) => {
      const verdict = !r.aioPresent
        ? `<span style="color:${INK};opacity:0.55;">No AI answer</span>`
        : r.cited
          ? `<span style="color:#1B7F4B;font-weight:600;">You were cited</span>`
          : `<span style="color:#B3261E;font-weight:600;">Not cited</span>`;
      return `<tr>
        <td style="padding:8px 12px;border-bottom:1px solid ${ICY};color:${INK};font-size:12px;">${escape(r.query)}</td>
        <td style="padding:8px 12px;border-bottom:1px solid ${ICY};font-size:12px;white-space:nowrap;">${verdict}</td>
      </tr>`;
    })
    .join("");

  const competitorRows =
    args.competitors.length === 0
      ? args.googleKeptCitations
        ? `<div style="background-color:${CLOUD};border:1px solid ${ICY};border-radius:2px;padding:16px 20px;margin:0 0 20px;">
            <p style="color:${NAVY};font-size:13px;font-weight:600;margin:0 0 8px;">Google kept every citation for itself.</p>
            <p style="color:${INK};font-size:13px;line-height:1.7;margin:0;">In these AI answers, Google didn't cite a single business website — every reference pointed to its own properties (Maps and Business Profiles). In your market, AI visibility runs through your <strong>Google Business Profile first, your website second</strong> — a layer most local businesses haven't optimized yet. That's the opening.</p>
          </div>`
        : `<p style="color:${INK};font-size:13px;line-height:1.7;margin:0 0 12px;">No competitor domains were cited in these AI answers.</p>`
      : `<table style="width:100%;border-collapse:collapse;margin:0 0 20px;">
          ${args.competitors
            .map(
              (c) => `<tr>
                <td style="padding:8px 12px;border-bottom:1px solid ${ICY};color:${NAVY};font-size:12px;font-weight:600;">${escape(c.domain)}</td>
                <td style="padding:8px 12px;border-bottom:1px solid ${ICY};color:${INK};font-size:12px;text-align:right;">cited in ${c.citedIn} of ${args.results.length} answers</td>
              </tr>`,
            )
            .join("")}
        </table>`;

  const html = shell(`
    <h1 style="color:${NAVY};font-size:20px;font-weight:600;margin:0 0 16px;">Your full AI Visibility Snapshot</h1>
    <p style="color:${INK};font-size:14px;line-height:1.7;margin:0 0 20px;">
      Here's everything Google's AI answers showed for
      <strong>${escape(args.domain)}</strong> (${escape(args.categoryLabel)}${args.city ? ` · ${escape(args.city)}` : ""}).
    </p>
    ${scoreBlock}
    <p style="color:${NAVY};font-size:13px;font-weight:600;margin:0 0 8px;">Query-by-query verdicts</p>
    <table style="width:100%;border-collapse:collapse;margin:0 0 20px;">${queryRows}</table>
    <p style="color:${NAVY};font-size:13px;font-weight:600;margin:0 0 8px;">Every competitor Google cited instead of you</p>
    ${competitorRows}
    ${args.readiness ? readinessEmailRows(args.readiness, escape) : ""}
    <p style="color:${INK};font-size:14px;line-height:1.7;margin:0 0 12px;">
      Want this fixed? The <strong>Initial Audit ($399)</strong> maps every AI answer in
      your market, finds why competitors get cited, and hands you the plan to take their spot.
    </p>
    ${button(auditHref, "Book your full Initial Audit ($399)")}
  `);
  return {
    subject: `Your AI Visibility Snapshot — ${args.domain}`,
    html,
  };
}

/**
 * Fired when a generated report lands in `in_review`: staff must preview and
 * approve it before the client is emailed (report review gate).
 */
export async function notifyStaffReportInReview(
  tenantId: number,
  reportId: number,
  opts: { hqOrigin?: string } = {},
): Promise<{ ok: boolean }> {
  try {
    const db = getDb();
    const tenant = await db.query.tenants.findFirst({
      where: eq(tenants.id, tenantId),
    });
    if (!tenant) return { ok: false };
    const hqUrl = `${opts.hqOrigin ?? ""}/admin/clients/${tenantId}`;
    const { html } = staffAlertEmail({
      headline: `Report ready for review — ${tenant.name}`,
      lines: [
        `Report #${reportId} for <strong>${tenant.name}</strong> has been generated and is waiting for staff review.`,
      ],
      action: `Preview the report in HQ, then Approve &amp; send (emails the client) or Hold.`,
      hqUrl,
    });
    const result = await sendEmail({
      to: staffNotifyEmail(),
      subject: `Report ready for review — ${tenant.name}`,
      html,
      tenantId,
      reportId,
    });
    return { ok: result.ok };
  } catch (err) {
    console.error("[email] notifyStaffReportInReview failed:", err);
    return { ok: false };
  }
}
