import { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Icon } from '@iconify/react';
import { trpc } from '@/providers/trpc';
import { icons } from '@/lib/icons';
import { cn } from '@/lib/utils';

const STATUS_STYLES: Record<string, { label: string; color: string; bg: string }> = {
  cited: { label: 'Cited', color: 'text-emerald-600', bg: 'bg-emerald-50' },
  mentioned: { label: 'Mentioned', color: 'text-amber-600', bg: 'bg-amber-50' },
  absent: { label: 'Absent', color: 'text-ares-primaryDark', bg: 'bg-rose-50' },
  no_aio: { label: 'No AIO', color: 'text-ares-muted', bg: 'bg-gray-50' },
};

function StatusBadge({ status }: { status: string }) {
  const s = STATUS_STYLES[status] ?? { label: status, color: 'text-ares-muted', bg: 'bg-gray-50' };
  return (
    <span className={cn('inline-flex items-center rounded-ares px-2 py-0.5 text-[11px] font-normal', s.bg, s.color)}>
      {s.label}
    </span>
  );
}

function Favicon({ domain }: { domain: string }) {
  return (
    <img
      src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32`}
      alt=""
      className="h-4 w-4 shrink-0 rounded-sm"
      loading="lazy"
      onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
    />
  );
}

export default function GapCheckPanel() {
  const [expandedRow, setExpandedRow] = useState<number | null>(null);
  const [briefGapCheckId, setBriefGapCheckId] = useState<number | null>(null);
  const [briefCompetitor, setBriefCompetitor] = useState<string>('');
  const [showBrief, setShowBrief] = useState(false);
  const [copied, setCopied] = useState(false);

  const gapList = trpc.citations.gapList.useQuery({ days: 30 });
  const leaderboard = trpc.citations.citationLeaderboard.useQuery({ days: 30 });
  const runMutation = trpc.citations.runGapCheck.useMutation({
    onSuccess: () => {
      gapList.refetch();
      leaderboard.refetch();
    },
  });
  const briefMutation = trpc.citations.generateBrief.useMutation({
    onSuccess: () => {
      setShowBrief(true);
    },
  });
  const saveMutation = trpc.citations.saveBriefToActionPlan.useMutation({
    onSuccess: () => {
      setShowBrief(false);
      setBriefGapCheckId(null);
    },
  });

  const data = gapList.data;
  const summary = data?.summary;
  const totalWithAio = (summary?.cited ?? 0) + (summary?.mentioned ?? 0) + (summary?.absent ?? 0);
  const shareOfCitation = totalWithAio > 0 ? Math.round(((summary?.cited ?? 0) / totalWithAio) * 100) : 0;

  const handleGenerateBrief = (gapCheckId: number, competitorDomain: string) => {
    setBriefGapCheckId(gapCheckId);
    setBriefCompetitor(competitorDomain);
    briefMutation.mutate({ gapCheckId, competitorDomain });
  };

  const handleCopy = (markdown: string) => {
    navigator.clipboard.writeText(markdown).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const isRunning = runMutation.isPending;
  const promptCount = data?.rows?.length ?? 0;
  const costEstimate = (promptCount * 0.0045).toFixed(2);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="font-label text-ares-primary">Citation Gaps</p>
          <p className="mt-1 text-[12px] text-ares-muted">
            Detect AI Overview presence for your tracked prompts.
          </p>
        </div>
        <button
          type="button"
          onClick={() => runMutation.mutate()}
          disabled={isRunning}
          className={cn(
            'btn-primary flex items-center gap-2 !px-4 !py-2',
            isRunning && 'opacity-60 cursor-not-allowed'
          )}
        >
          <Icon icon={isRunning ? icons.pulse2 : icons.magnifer} width={14} height={14} />
          {isRunning ? 'Running…' : 'Run gap check'}
        </button>
      </div>

      {/* Cost estimate */}
      <p className="text-[11px] text-ares-muted">
        Cost estimate: ~${costEstimate} ({promptCount} prompts × ~$0.0045 live; cached when fresh)
      </p>

      {/* Run result */}
      {runMutation.data && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          className="rounded-ares border border-ares-border bg-ares-card p-4"
        >
          <p className="text-[12px] text-ares-secondarytext">
            Run complete: {runMutation.data.runCount} prompts checked
            {runMutation.data.capped && ' (capped at 20)'}.&nbsp;
            <span className="text-ares-primary">${runMutation.data.totalCost.toFixed(4)}</span>&nbsp;
            ({runMutation.data.liveCount} live / {runMutation.data.cacheCount} cached)
          </p>
        </motion.div>
      )}

      {/* Summary chips */}
      {summary && (
        <div className="grid gap-3 sm:grid-cols-5">
          {[
            { label: 'Cited', value: summary.cited, color: 'text-emerald-600' },
            { label: 'Mentioned', value: summary.mentioned, color: 'text-amber-600' },
            { label: 'Absent', value: summary.absent, color: 'text-ares-primaryDark' },
            { label: 'No AIO', value: summary.noAio, color: 'text-ares-muted' },
            { label: 'Share of citation', value: `${shareOfCitation}%`, color: 'text-ares-primary' },
          ].map((chip) => (
            <div key={chip.label} className="kpi-tile flex items-center justify-between">
              <span className="text-[11px] text-ares-muted">{chip.label}</span>
              <span className={cn('font-display-num text-[20px]', chip.color)}>{chip.value}</span>
            </div>
          ))}
        </div>
      )}

      {/* Gaps table */}
      <section className="rounded-ares border border-ares-border bg-ares-card p-4 md:p-6">
        <p className="font-label mb-4 text-ares-primary">Gap results</p>
        {gapList.isLoading && (
          <div className="space-y-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-12 animate-pulse rounded-ares bg-ares-secondary/60" />
            ))}
          </div>
        )}
        {!gapList.isLoading && data && (
          <div className="overflow-x-auto">
            <table className="data-table min-w-[720px]">
              <thead>
                <tr>
                  <th>Prompt / Keyword</th>
                  <th className="w-28">Status</th>
                  <th className="w-48">Top cited</th>
                  <th className="w-28">Last checked</th>
                  <th className="w-20 text-right">Source</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row) => (
                  <>
                    <tr
                      key={row.id}
                      className="cursor-pointer transition-colors duration-150 hover:bg-ares-primary/[0.04]"
                      onClick={() => setExpandedRow(expandedRow === row.id ? null : row.id)}
                    >
                      <td className="max-w-[300px] truncate text-ares-secondarytext">{row.keyword}</td>
                      <td><StatusBadge status={row.status} /></td>
                      <td>
                        <div className="flex flex-wrap gap-1.5">
                          {row.citedDomains.slice(0, 3).map((ref) => (
                            <span key={ref.domain} className="inline-flex items-center gap-1 rounded-ares bg-ares-pageBg px-1.5 py-0.5 text-[10px] text-ares-muted">
                              <Favicon domain={ref.domain} />
                              {ref.domain}
                            </span>
                          ))}
                          {row.citedDomains.length === 0 && (
                            <span className="text-[10px] text-ares-muted">—</span>
                          )}
                        </div>
                      </td>
                      <td className="text-ares-muted">
                        {new Date(row.checkedAt).toLocaleDateString('en-US', { month: 'short', day: '2-digit' })}
                      </td>
                      <td className="text-right">
                        <span className={cn('text-[10px]', row.dataSource === 'live' ? 'text-ares-primary' : 'text-ares-muted')}>
                          {row.dataSource === 'live' ? 'Live' : 'Cache'}
                        </span>
                      </td>
                    </tr>
                    <AnimatePresence>
                      {expandedRow === row.id && (
                        <motion.tr
                          initial={{ opacity: 0, height: 0 }}
                          animate={{ opacity: 1, height: 'auto' }}
                          exit={{ opacity: 0, height: 0 }}
                          transition={{ duration: 0.2 }}
                        >
                          <td colSpan={5} className="bg-ares-pageBg/40">
                            <div className="space-y-3 p-4">
                              {row.citedDomains.length > 0 ? (
                                <div className="space-y-2">
                                  <p className="text-[11px] text-ares-muted">Cited sources</p>
                                  {row.citedDomains.map((ref) => (
                                    <div key={ref.url} className="flex items-center justify-between gap-3">
                                      <a
                                        href={ref.url}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="inline-flex items-center gap-2 text-[11px] text-ares-link transition-colors hover:text-ares-primary"
                                      >
                                        <Favicon domain={ref.domain} />
                                        <span className="max-w-[400px] truncate">{ref.title || ref.url}</span>
                                      </a>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleGenerateBrief(row.id, ref.domain);
                                        }}
                                        disabled={briefMutation.isPending && briefGapCheckId === row.id}
                                        className="text-[10px] uppercase tracking-[0.08em] text-ares-link transition-colors hover:text-ares-primary disabled:opacity-50"
                                      >
                                        {briefMutation.isPending && briefGapCheckId === row.id ? 'Generating…' : 'Generate Brief'}
                                      </button>
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                <p className="text-[11px] text-ares-muted">No sources cited in AI Overview.</p>
                              )}
                            </div>
                          </td>
                        </motion.tr>
                      )}
                    </AnimatePresence>
                  </>
                ))}
                {data.rows.length === 0 && (
                  <tr>
                    <td colSpan={5} className="text-center text-ares-muted">
                      No gap checks yet. Click "Run gap check" to start.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Leaderboard */}
      <section className="rounded-ares border border-ares-border bg-ares-card p-4 md:p-6">
        <p className="font-label mb-4 text-ares-primary">Citation leaderboard</p>
        {leaderboard.isLoading && (
          <div className="space-y-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-8 animate-pulse rounded-ares bg-ares-secondary/60" />
            ))}
          </div>
        )}
        {leaderboard.data && (
          <div className="space-y-3">
            {leaderboard.data.leaderboard.map((item, i) => (
              <motion.div
                key={item.domain}
                initial={{ opacity: 0, x: -8 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: i * 0.04 }}
                className="flex items-center gap-3"
              >
                <span className="w-5 text-[11px] text-ares-muted">{i + 1}</span>
                <Favicon domain={item.domain} />
                <span className="flex-1 text-[12px] text-ares-secondarytext">{item.domain}</span>
                <span className="text-[11px] text-ares-muted">{item.citationCount} citations</span>
                <div className="bar-track w-24">
                  <motion.div
                    className="h-full rounded-ares bg-ares-primary"
                    initial={{ width: 0 }}
                    animate={{ width: `${Math.min(100, item.citationCount * 10)}%` }}
                    transition={{ duration: 0.6, delay: i * 0.04 }}
                  />
                </div>
              </motion.div>
            ))}
            {leaderboard.data.leaderboard.length === 0 && (
              <p className="text-[11px] text-ares-muted">No citation data yet.</p>
            )}
          </div>
        )}
      </section>

      {/* Brief drawer */}
      <AnimatePresence>
        {showBrief && briefMutation.data && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="fixed inset-0 z-40 bg-ares-tertiary/30"
              onClick={() => setShowBrief(false)}
            />
            <motion.aside
              initial={{ x: 520 }}
              animate={{ x: 0 }}
              exit={{ x: 520 }}
              transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
              className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[520px] flex-col border-l border-ares-border bg-ares-surface"
            >
              <div className="flex h-14 items-center justify-between border-b border-ares-border px-5">
                <div className="flex items-center gap-2.5">
                  <Icon icon={icons.documentText} width={18} height={18} className="text-ares-primary" />
                  <span className="font-display text-[15px]">Content Brief</span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowBrief(false)}
                  className="flex h-8 w-8 items-center justify-center rounded-ares text-ares-muted transition-colors hover:text-ares-primary"
                >
                  <Icon icon={icons.closeCircle} width={18} height={18} />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-5">
                <div className="mb-4 flex items-center gap-2">
                  <span className="badge-pill text-ares-muted">{briefCompetitor}</span>
                  <span className="badge-pill text-ares-muted">{data?.rows.find((r) => r.id === briefGapCheckId)?.keyword}</span>
                </div>
                <div className="prose prose-sm max-w-none text-ares-secondarytext">
                  <pre className="whitespace-pre-wrap font-body text-[12px] leading-[20px]">
                    {briefMutation.data.markdown}
                  </pre>
                </div>
              </div>
              <div className="flex items-center gap-3 border-t border-ares-border p-4">
                <button
                  type="button"
                  onClick={() => handleCopy(briefMutation.data.markdown)}
                  className="btn-secondary flex items-center gap-2 !px-4 !py-2"
                >
                  <Icon icon={copied ? icons.checkCircle : icons.copyLinear} width={14} height={14} />
                  {copied ? 'Copied' : 'Copy Markdown'}
                </button>
                <button
                  type="button"
                  onClick={() => saveMutation.mutate({ briefId: briefMutation.data.briefId })}
                  disabled={saveMutation.isPending}
                  className={cn('btn-primary flex items-center gap-2 !px-4 !py-2', saveMutation.isPending && 'opacity-60')}
                >
                  <Icon icon={icons.addCircle} width={14} height={14} />
                  {saveMutation.isPending ? 'Saving…' : 'Save to Action Plan'}
                </button>
              </div>
            </motion.aside>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}
