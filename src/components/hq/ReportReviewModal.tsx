import { useState } from 'react';
import { Icon } from '@iconify/react';
import { trpc } from '@/providers/trpc';
import { icons } from '@/lib/icons';
import Modal from '@/components/portal/alerts/Modal';
import { LoadingBlock, ErrorBlock } from '@/components/portal/alerts/QueryState';
import AuditDocument from '@/components/report/AuditDocument';

/** llms.txt current-status chip — readiness status colors (green/amber/red/gray). */
const LLMS_STATUS_CHIP: Record<string, string> = {
  present: 'border-emerald-300 bg-emerald-50 text-emerald-700',
  missing: 'border-amber-300 bg-amber-50 text-amber-700',
  protected: 'border-amber-300 bg-amber-50 text-amber-700',
  unknown: 'border-gray-300 bg-gray-50 text-gray-500',
};

function llmsStatusChipClass(status: string): string {
  return LLMS_STATUS_CHIP[status] ?? LLMS_STATUS_CHIP.unknown;
}

/**
 * Phase 1.5 report review gate: staff preview of a generated report before
 * it goes to the client. Shows exactly what the payload contains (score,
 * period, integrations, summary) with Approve & send / Hold actions.
 * Used from both HqClientDetail and HqReports.
 */
export default function ReportReviewModal({
  reportId,
  onClose,
  onChanged,
  onError,
}: {
  reportId: number | null;
  onClose: () => void;
  onChanged: () => void | Promise<unknown>;
  onError: (message: string) => void;
}) {
  const review = trpc.hq.reviewReport.useQuery(
    { reportId: reportId ?? 0 },
    { enabled: reportId !== null }
  );
  const approve = trpc.hq.approveReport.useMutation({
    onSuccess: async (r) => {
      await onChanged();
      onClose();
      onError(`Report approved & sent — ${r.emailed}/${r.emailAttempts} notifications sent.`);
    },
    onError: (err) => onError(err.message),
  });

  const report = review.data?.report;
  const payload = report?.payload;
  const llmsTxt = payload?.llmsTxt;
  const tenantDomain = review.data?.tenantDomain;
  const [copied, setCopied] = useState(false);

  const copyLlmsTxt = async () => {
    if (!llmsTxt?.content) return;
    try {
      await navigator.clipboard.writeText(llmsTxt.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      onError('Copy failed — select the preview text manually.');
    }
  };

  const downloadLlmsTxt = () => {
    if (!llmsTxt?.content) return;
    const url = URL.createObjectURL(new Blob([llmsTxt.content], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'llms.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  const auditDoc = report?.type === 'initial_audit' ? payload?.audit : undefined;

  return (
    <Modal
      open={reportId !== null}
      onClose={onClose}
      title={report ? `Review report — ${review.data?.tenantName ?? ''}` : 'Review report'}
      size={auditDoc ? 'xl' : 'md'}
      footer={
        <>
          <button className="btn-secondary px-4 py-2 text-[12px]" onClick={onClose}>
            Hold
          </button>
          <button
            className="btn-primary px-4 py-2 text-[12px]"
            disabled={approve.isPending || report?.status !== 'in_review'}
            title={report?.status !== 'in_review' ? 'Only in_review reports can be approved' : undefined}
            onClick={() => report && approve.mutate({ reportId: report.id })}
          >
            <Icon icon={icons.checkCircle} width={14} height={14} />
            {approve.isPending ? 'Sending…' : 'Approve & send'}
          </button>
        </>
      }
    >
      {review.isLoading && <LoadingBlock rows={4} />}
      {review.error && <ErrorBlock message={review.error.message} onRetry={() => review.refetch()} />}
      {report && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <span className="badge-pill text-ares-muted">{report.status}</span>
            <span className="text-[11px] font-light text-ares-muted">
              {report.type === 'initial_audit' ? 'Initial Audit' : 'Monthly'} · {report.periodLabel}
            </span>
          </div>

          {/* Full branded audit document (flagship) — staff preview is exactly
              what the client sees in the portal. Monthly reports and pre-
              document audits keep the compact preview below. */}
          {auditDoc && <AuditDocument audit={auditDoc} variant="hq" showPrintButton={false} />}

          {!auditDoc && (
            <>
              <div className="rounded-ares border border-ares-border bg-ares-pageBg p-4">
                <p className="font-label text-ares-muted">Headline AI visibility score</p>
                <p className="font-display-num mt-1 text-[26px] text-ares-primaryDark">
                  {payload?.headlineScore !== undefined ? `${payload.headlineScore}/100` : '—'}
                </p>
              </div>

              <dl className="space-y-2 text-[12px] font-light text-ares-secondarytext">
                <div className="flex justify-between gap-4">
                  <dt className="text-ares-muted">Google integrations connected</dt>
                  <dd>{payload?.integrationsConnected ?? 0}/3</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-ares-muted">Generated</dt>
                  <dd>{payload?.generatedAt ? new Date(payload.generatedAt).toLocaleString('en-US') : '—'}</dd>
                </div>
              </dl>

              {payload?.summary && (
                <p className="rounded-ares border border-ares-border/60 bg-ares-card px-3 py-2 text-[12px] font-light leading-relaxed text-ares-secondarytext">
                  {payload.summary}
                </p>
              )}
            </>
          )}

          {llmsTxt && (
            <div className="space-y-2 rounded-ares border border-ares-border bg-ares-pageBg p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="font-label text-ares-muted">llms.txt deliverable</p>
                <span
                  className={`rounded-ares border px-2 py-0.5 text-[10px] font-medium ${llmsStatusChipClass(llmsTxt.currentStatus)}`}
                >
                  {llmsTxt.currentStatus}
                </span>
              </div>

              {llmsTxt.content ? (
                <>
                  <p className="text-[11px] font-light text-ares-secondarytext">{llmsTxt.note}</p>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-ares border border-ares-border/60 bg-ares-card p-3 font-mono text-[11px] leading-relaxed text-ares-secondarytext">
                    {llmsTxt.content}
                  </pre>
                  <div className="flex items-center gap-2">
                    <button
                      className="btn-secondary flex items-center gap-1 px-3 py-1.5 text-[11px]"
                      onClick={copyLlmsTxt}
                    >
                      <Icon icon={icons.copyLinear} width={13} height={13} />
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                    <button
                      className="btn-secondary flex items-center gap-1 px-3 py-1.5 text-[11px]"
                      onClick={downloadLlmsTxt}
                    >
                      <Icon icon={icons.downloadMinimalistic} width={13} height={13} />
                      Download llms.txt
                    </button>
                  </div>
                  <p className="text-[10px] font-light text-ares-muted">
                    Send during the walkthrough — the client (or their web team) places this file
                    at {tenantDomain || 'the client domain'}/llms.txt.
                  </p>
                </>
              ) : (
                <p className="flex items-start gap-1.5 rounded-ares border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] font-light text-amber-700">
                  <Icon icon={icons.dangerTriangle} width={13} height={13} className="mt-0.5 shrink-0" />
                  <span>
                    {llmsTxt.note} — complete this before approving; the client email promises the
                    llms.txt deliverable.
                  </span>
                </p>
              )}
            </div>
          )}

          <p className="text-[10px] font-light text-ares-muted">
            Approving emails this report to every contact with report notifications on and flips the
            client to active. Holding keeps it in the review queue.
          </p>
        </div>
      )}
    </Modal>
  );
}
