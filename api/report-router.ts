import { and, desc, eq, inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { reportMonths, reports } from "@db/schema";
import { createRouter, authedQuery } from "./middleware";
import { getDb } from "./queries/connection";
import { requireTenant } from "./tenant";

/**
 * Monthly AI Visibility Report (report.md).
 *
 * Reports are served from `report_months.payload` — assembled snapshots frozen
 * at generation time — so archive months render exactly as delivered (report.md
 * §S3) instead of drifting with live scan data. This was chosen over deriving
 * reports live from scans.
 */
export const reportRouter = createRouter({
  /** Archive list for the month selector (report.md §S1). */
  list: authedQuery.query(async ({ ctx }) => {
    const { tenantId } = await requireTenant(ctx.user.id);
    const rows = await getDb()
      .select()
      .from(reportMonths)
      .where(eq(reportMonths.tenantId, tenantId))
      .orderBy(desc(reportMonths.month));
    return rows.map((r) => ({
      month: r.month,
      reportId: r.reportId,
      generatedAt: r.generatedAt,
    }));
  }),

  /** Full section payload for one month (default: current/latest). */
  byMonth: authedQuery
    .input(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() }).optional())
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const db = getDb();
      const row = input?.month
        ? await db.query.reportMonths.findFirst({
            where: and(
              eq(reportMonths.tenantId, tenantId),
              eq(reportMonths.month, input.month),
            ),
          })
        : await db.query.reportMonths.findFirst({
            where: eq(reportMonths.tenantId, tenantId),
            orderBy: [desc(reportMonths.month)],
          });
      if (!row) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: input?.month
            ? `No report for ${input.month}`
            : "No report generated yet",
        });
      }
      return {
        month: row.month,
        reportId: row.reportId,
        generatedAt: row.generatedAt,
        payload: row.payload,
      };
    }),

  /**
   * Initial Audit documents delivered to this tenant (status sent/complete —
   * in_review drafts are staff-only). Used for the portal audit archive.
   */
  auditList: authedQuery.query(async ({ ctx }) => {
    const { tenantId } = await requireTenant(ctx.user.id);
    const rows = await getDb()
      .select({
        id: reports.id,
        periodLabel: reports.periodLabel,
        status: reports.status,
        completedAt: reports.completedAt,
        createdAt: reports.createdAt,
      })
      .from(reports)
      .where(
        and(
          eq(reports.tenantId, tenantId),
          eq(reports.type, "initial_audit"),
          inArray(reports.status, ["sent", "complete"]),
        ),
      )
      .orderBy(desc(reports.createdAt));
    return rows;
  }),

  /**
   * One Initial Audit document for the portal view. TENANT ISOLATION: the
   * caller's membership tenant must match the report's tenant — anything
   * else is NOT_FOUND (no existence leak). Only delivered reports
   * (sent/complete) are visible to clients.
   */
  auditById: authedQuery
    .input(z.object({ reportId: z.number().int().positive() }))
    .query(async ({ ctx, input }) => {
      const { tenantId } = await requireTenant(ctx.user.id);
      const row = await getDb().query.reports.findFirst({
        where: and(
          eq(reports.id, input.reportId),
          eq(reports.tenantId, tenantId),
          eq(reports.type, "initial_audit"),
          inArray(reports.status, ["sent", "complete"]),
        ),
      });
      if (!row) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Audit report not found.",
        });
      }
      return {
        report: {
          id: row.id,
          periodLabel: row.periodLabel,
          status: row.status,
          completedAt: row.completedAt,
          createdAt: row.createdAt,
        },
        payload: row.payload,
      };
    }),
});
