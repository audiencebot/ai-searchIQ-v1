import { Icon } from '@iconify/react';
import { trpc } from '@/providers/trpc';
import { icons } from '@/lib/icons';
import PageHeader from '@/components/portal/alerts/PageHeader';
import { LoadingBlock, ErrorBlock } from '@/components/portal/alerts/QueryState';
import { BUSINESS_CATEGORY_LABELS, type BusinessCategory } from '@contracts/constants';

const money = (n: number | null) =>
  n == null ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 })}`;

/**
 * HQ Leads (/admin/leads) — public captures from the free AI Visibility
 * Snapshot lead magnet. Newest first + summary strip.
 */
export default function HqLeads() {
  const leads = trpc.hq.snapshotLeads.useQuery(undefined, { retry: false });

  return (
    <div className="space-y-6">
      <PageHeader eyebrow="Lead magnet" title="Snapshot leads" />

      {leads.isLoading && <LoadingBlock rows={6} />}
      {leads.error && <ErrorBlock message={leads.error.message} onRetry={() => leads.refetch()} />}

      {leads.data && (
        <>
          {/* Summary strip */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {[
              { label: 'Total leads', value: String(leads.data.summary.total) },
              { label: 'This week', value: String(leads.data.summary.thisWeek) },
              {
                label: 'Avg score',
                value: leads.data.summary.avgScore == null ? '—' : `${leads.data.summary.avgScore}/100`,
              },
            ].map((s) => (
              <div key={s.label} className="rounded-ares border border-ares-border bg-ares-card px-4 py-3">
                <p className="font-label text-ares-muted">{s.label}</p>
                <p className="mt-1 text-[22px] font-light text-ares-text">{s.value}</p>
              </div>
            ))}
          </div>

          <div className="overflow-x-auto rounded-ares border border-ares-border bg-ares-card">
            <table className="w-full min-w-[820px] text-left text-[12px]">
              <thead>
                <tr className="border-b border-ares-border">
                  {['Date', 'Email', 'Domain', 'Category', 'City', 'Score', 'Cost'].map((h) => (
                    <th key={h} className="font-label px-4 py-3 text-ares-muted">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {leads.data.rows.map((r) => (
                  <tr key={r.id} className="border-b border-ares-border/50 last:border-0 hover:bg-ares-pageBg/60">
                    <td className="px-4 py-3 font-light text-ares-secondarytext whitespace-nowrap">
                      {new Date(r.createdAt).toLocaleString('en-US', {
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                      })}
                    </td>
                    <td className="px-4 py-3 font-light text-ares-text">
                      {r.email ?? <span className="text-ares-muted">not unlocked</span>}
                    </td>
                    <td className="px-4 py-3 font-normal text-ares-primaryDark">{r.domain}</td>
                    <td className="px-4 py-3 font-light text-ares-secondarytext">
                      {BUSINESS_CATEGORY_LABELS[r.category as BusinessCategory] ?? r.category}
                    </td>
                    <td className="px-4 py-3 font-light text-ares-secondarytext">{r.city ?? '—'}</td>
                    <td className="px-4 py-3 font-light text-ares-text">
                      {r.score == null ? 'no AIO' : `${r.score}/100`}
                    </td>
                    <td className="px-4 py-3 font-light text-ares-secondarytext">{money(r.runCost)}</td>
                  </tr>
                ))}
                {leads.data.rows.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center">
                      <Icon icon={icons.userPlusRounded} width={22} height={22} className="mx-auto text-ares-muted" />
                      <p className="mt-2 text-[12px] font-light text-ares-muted">
                        No snapshot leads yet — share /snapshot to start capturing them.
                      </p>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
