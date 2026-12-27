import { Link, useParams } from 'react-router';
import { Icon } from '@iconify/react';
import { trpc } from '@/providers/trpc';
import { icons } from '@/lib/icons';
import AuditDocument from '@/components/report/AuditDocument';
import { LoadingBlock } from '@/components/portal/alerts/QueryState';

/**
 * Client portal — Initial Audit document view (/app/audit/:reportId).
 *
 * Tenant isolation is enforced server-side (report.auditById resolves the
 * caller's tenant and 404s on any mismatch); this page only renders what the
 * scoped query returns. The payload is a frozen snapshot, so the document
 * renders exactly as approved by staff.
 */
export default function Audit() {
  const params = useParams<{ reportId: string }>();
  const reportId = Number(params.reportId);
  const validId = Number.isInteger(reportId) && reportId > 0;

  const query = trpc.report.auditById.useQuery(
    { reportId },
    { enabled: validId, retry: false }
  );

  const audit = query.data?.payload?.audit;

  return (
    <div>
      <div className="audit-no-print mb-6 flex flex-wrap items-center justify-between gap-3 rounded-ares border border-ares-border bg-ares-card px-4 py-3">
        <div className="flex items-center gap-3">
          <Icon icon={icons.documentText} width={16} height={16} className="text-ares-primary" />
          <span className="font-label text-[12px] normal-case tracking-[0.02em] text-ares-text">
            Initial AI Visibility Audit
          </span>
          {query.data?.report && (
            <span className="text-[11px] font-light text-ares-muted">
              {query.data.report.periodLabel}
            </span>
          )}
        </div>
        <Link
          to="/app/report"
          className="btn-secondary !px-3 !py-2 text-[11px]"
        >
          <Icon icon={icons.altArrowLeft} width={13} height={13} />
          Monthly reports
        </Link>
      </div>

      {!validId || query.isError ? (
        <div className="mx-auto flex max-w-[820px] flex-col items-center gap-4 rounded-ares bg-ares-surface p-24 text-center shadow-paper">
          <Icon icon={icons.dangerTriangle} width={28} height={28} className="text-ares-primary" />
          <p className="font-body text-ares-secondarytext">
            This audit report isn't available. It may still be in review — you'll get an email when
            it's ready.
          </p>
          <Link to="/app" className="btn-secondary">Back to the dashboard</Link>
        </div>
      ) : query.isLoading ? (
        <div className="mx-auto max-w-[860px] rounded-ares bg-ares-surface p-10 shadow-paper">
          <LoadingBlock rows={6} />
        </div>
      ) : !audit ? (
        <div className="mx-auto flex max-w-[820px] flex-col items-center gap-4 rounded-ares bg-ares-surface p-24 text-center shadow-paper">
          <Icon icon={icons.documentText} width={28} height={28} className="text-ares-primary" />
          <p className="font-body text-ares-secondarytext">
            This audit predates the full-document format. Contact us and we'll re-issue it.
          </p>
        </div>
      ) : (
        <AuditDocument audit={audit} variant="portal" />
      )}

      <p className="audit-no-print mx-auto mt-6 max-w-[820px] text-center text-[10px] font-light text-ares-muted">
        Questions about this audit? Reply to your report email — or bring them to the walkthrough
        call.
      </p>
    </div>
  );
}
