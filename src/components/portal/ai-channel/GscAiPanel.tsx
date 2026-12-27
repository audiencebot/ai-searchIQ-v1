import { useMemo } from 'react';
import { Link } from 'react-router';
import { Icon } from '@iconify/react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { trpc } from '@/providers/trpc';
import { icons } from '@/lib/icons';
import {
  ErrorCard,
  Reveal,
  Skeleton,
  fmtDate,
  fmtDateLong,
  useCountUp,
} from '@/components/portal/dashboard/shared';
import type { GscAiSurfaces } from './shared';

/**
 * AI Overviews & AI Mode — Google Search Console (generativeAi scope).
 * Google-sourced AI-surface visibility for the tenant's connected property:
 * clicks/impressions by date, page, country, and device (never by query),
 * plus AI share of total Search clicks. History starts May 18, 2026.
 */

const CLICKS_COLOR = '#3289AE'; // Editorial Blue
const IMPRESSIONS_COLOR = '#83D6FA'; // Signal Blue

function fmtPct(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

/** GSC page keys are absolute URLs — show the path, keep the URL on hover. */
function pagePath(url: string): string {
  const path = url.replace(/^https?:\/\/[^/]+/i, '');
  return path === '' ? '/' : path;
}

const DEVICE_LABELS: Record<string, string> = {
  DESKTOP: 'Desktop',
  MOBILE: 'Mobile',
  TABLET: 'Tablet',
};

function deviceLabel(device: string): string {
  return DEVICE_LABELS[device.toUpperCase()] ?? device;
}

function KpiTile({
  label,
  value,
  hint,
  delay,
}: {
  label: string;
  value: string;
  hint: string;
  delay: number;
}) {
  return (
    <Reveal delay={delay} className="action-card p-5">
      <p className="font-label text-ares-muted">{label}</p>
      <p className="font-display mt-3 text-[30px] leading-none text-ares-text">{value}</p>
      <p className="mt-2 text-[11px] font-light leading-snug text-ares-muted">{hint}</p>
    </Reveal>
  );
}

function CountUpTile({
  label,
  value,
  hint,
  delay,
}: {
  label: string;
  value: number;
  hint: string;
  delay: number;
}) {
  const display = useCountUp(value, 900, delay * 1000);
  return <KpiTile label={label} value={display.toLocaleString()} hint={hint} delay={delay} />;
}

type TrendPoint = GscAiSurfaces['trend'][number] & { label: string };

function TrendTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: { payload: TrendPoint; dataKey: string; value: number }[];
}) {
  if (!active || !payload?.length) return null;
  const point = payload[0].payload;
  const rows: { key: string; label: string; color: string }[] = [
    { key: 'clicks', label: 'AI clicks', color: CLICKS_COLOR },
    { key: 'impressions', label: 'AI impressions', color: IMPRESSIONS_COLOR },
  ];
  return (
    <div className="rounded-ares border border-ares-border bg-ares-card p-3 shadow-paper">
      <p className="font-label text-ares-muted">{fmtDateLong(point.date)}</p>
      <div className="mt-2 space-y-1">
        {rows.map((r) => (
          <div key={r.key} className="flex items-center gap-2 text-[11px] font-light">
            <span className="h-[2px] w-3 rounded-ares" style={{ background: r.color }} />
            <span className="text-ares-secondarytext">{r.label}</span>
            <span className="ml-auto pl-3 font-normal text-ares-primary">
              {point[r.key as 'clicks' | 'impressions'].toLocaleString()}
            </span>
          </div>
        ))}
        <div className="flex items-center gap-2 text-[11px] font-light">
          <span className="h-[2px] w-3 rounded-ares bg-transparent" />
          <span className="text-ares-secondarytext">CTR</span>
          <span className="ml-auto pl-3 font-normal text-ares-primary">{fmtPct(point.ctr)}</span>
        </div>
      </div>
    </div>
  );
}

/** Not-connected / inaccessible state — starts the same GSC OAuth flow as Settings → Integrations. */
function ConnectState({ reason }: { reason?: string }) {
  const authUrl = trpc.settings.googleAuthUrl.useMutation({
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
  });
  return (
    <div className="mx-auto flex max-w-[520px] flex-col items-center py-6 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-ares bg-ares-primary/[0.08]">
        <Icon icon={icons.plugCircle} width={24} height={24} className="text-ares-primary" />
      </span>
      <h3 className="font-display mt-4 text-[18px] text-ares-text">
        Connect Google Search Console to see AI-surface traffic.
      </h3>
      <p className="mt-2 text-[12px] font-light leading-relaxed text-ares-muted">
        {reason ??
          'AI Overview and AI Mode clicks and impressions come straight from your Search Console property — connect it once and this panel fills in automatically.'}
      </p>
      <div className="mt-5 flex items-center gap-3">
        <button
          type="button"
          onClick={() => authUrl.mutate({ service: 'gsc' })}
          disabled={authUrl.isPending}
          className="badge-pill border-ares-primary bg-ares-primary/[0.06] text-ares-primary transition-colors duration-200 hover:bg-ares-primary/[0.12] disabled:opacity-60"
        >
          <Icon icon={icons.linkLinear} width={12} height={12} />
          {authUrl.isPending ? 'Opening Google…' : 'Connect Search Console'}
        </button>
        <Link
          to="/app/settings?tab=integrations"
          className="text-[11px] font-light text-ares-muted underline-offset-2 transition-colors duration-200 hover:text-ares-secondarytext hover:underline"
        >
          Manage in Settings
        </Link>
      </div>
      {authUrl.isError && (
        <p className="mt-3 text-[11px] font-light text-ares-muted">{authUrl.error.message}</p>
      )}
    </div>
  );
}

/** Friendly empty state — the property simply had no AI-surface impressions. */
function NoDataState() {
  return (
    <div className="mx-auto flex max-w-[520px] flex-col items-center py-6 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-ares bg-ares-primary/[0.08]">
        <Icon icon={icons.eye} width={24} height={24} className="text-ares-primary" />
      </span>
      <p className="mt-4 max-w-[440px] text-[12px] font-light leading-relaxed text-ares-muted">
        No AI Overview or AI Mode impressions recorded for this period — as your pages start
        appearing in Google&rsquo;s AI answers, they&rsquo;ll show up here.
      </p>
    </div>
  );
}

export function GscAiPanel({ days }: { days: 7 | 30 | 90 }) {
  const query = trpc.analytics.gscAiSurfaces.useQuery({ days });
  const data = query.data;

  const chartRows = useMemo<TrendPoint[]>(
    () => (data?.trend ?? []).map((p) => ({ ...p, label: fmtDate(p.date) })),
    [data]
  );

  const hasAiRows =
    (data?.trend.length ?? 0) > 0 ||
    (data?.topPages.length ?? 0) > 0 ||
    (data?.byCountry.length ?? 0) > 0 ||
    (data?.byDevice.length ?? 0) > 0;

  const shareOfClicks =
    data && data.overall.clicks > 0 ? data.totals.clicks / data.overall.clicks : null;
  const shareOfImpressions =
    data && data.overall.impressions > 0
      ? data.totals.impressions / data.overall.impressions
      : null;

  return (
    <section className="space-y-4">
      <Reveal delay={0.05}>
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-ares bg-ares-primary/[0.08]">
            <Icon icon={icons.chart2} width={18} height={18} className="text-ares-primary" />
          </span>
          <div>
            <h2 className="font-display text-[18px] text-ares-text">
              AI Overviews &amp; AI Mode — Google Search Console
            </h2>
            <p className="text-[11px] font-light text-ares-muted">
              Clicks and impressions when your pages appear inside Google&rsquo;s AI answers.
            </p>
          </div>
          <span className="badge-pill ml-auto text-ares-muted">Search Console</span>
        </div>
      </Reveal>

      {query.isLoading && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-[120px]" />
          ))}
        </div>
      )}

      {query.isError && (
        <ErrorCard message="Search Console AI data unavailable." onRetry={() => query.refetch()} />
      )}

      {data && !data.available && (
        <Reveal delay={0.1} className="action-card p-8">
          <ConnectState reason={data.reason} />
        </Reveal>
      )}

      {data && data.available && !hasAiRows && (
        <Reveal delay={0.1} className="action-card p-8">
          <NoDataState />
        </Reveal>
      )}

      {data && data.available && hasAiRows && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <CountUpTile
              label="AI clicks"
              value={data.totals.clicks}
              hint="Visits from AI Overviews & AI Mode"
              delay={0.05}
            />
            <CountUpTile
              label="AI impressions"
              value={data.totals.impressions}
              hint="Times your pages showed in AI answers"
              delay={0.13}
            />
            <KpiTile
              label="AI CTR"
              value={fmtPct(data.totals.ctr)}
              hint="Clicks ÷ impressions on AI surfaces"
              delay={0.21}
            />
            <KpiTile
              label="Share of total clicks"
              value={shareOfClicks === null ? '—' : fmtPct(shareOfClicks)}
              hint={
                shareOfImpressions === null
                  ? 'AI share of all Search clicks'
                  : `AI answers drive ${fmtPct(shareOfImpressions)} of impressions`
              }
              delay={0.29}
            />
          </div>

          {chartRows.length > 0 && (
            <Reveal delay={0.12} className="action-card p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="font-label text-ares-primary">AI-surface trend — daily</p>
                <div className="flex flex-wrap gap-1.5">
                  <span className="badge-pill text-ares-muted">
                    <span
                      className="h-[2px] w-3 rounded-ares"
                      style={{ background: CLICKS_COLOR }}
                    />
                    AI clicks
                  </span>
                  <span className="badge-pill text-ares-muted">
                    <span
                      className="h-[2px] w-3 rounded-ares"
                      style={{ background: IMPRESSIONS_COLOR }}
                    />
                    AI impressions
                  </span>
                </div>
              </div>
              <div className="mt-6 h-[280px] w-full" key={days}>
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartRows} margin={{ top: 8, right: 0, bottom: 0, left: -18 }}>
                    <CartesianGrid stroke="rgba(189,234,255,0.45)" strokeWidth={1} vertical={false} />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: '#344148', fontFamily: 'Inter', fontWeight: 300 }}
                      tickLine={false}
                      axisLine={{ stroke: '#BDEAFF' }}
                      minTickGap={24}
                    />
                    <YAxis
                      yAxisId="clicks"
                      tick={{ fontSize: 11, fill: '#344148', fontFamily: 'Inter', fontWeight: 300 }}
                      tickLine={false}
                      axisLine={false}
                      allowDecimals={false}
                    />
                    <YAxis
                      yAxisId="impressions"
                      orientation="right"
                      tick={{ fontSize: 11, fill: '#344148', fontFamily: 'Inter', fontWeight: 300 }}
                      tickLine={false}
                      axisLine={false}
                      allowDecimals={false}
                    />
                    <Tooltip
                      content={<TrendTooltip />}
                      cursor={{ stroke: '#3289AE', strokeWidth: 1, strokeDasharray: '3 3' }}
                    />
                    <Area
                      type="monotone"
                      dataKey="impressions"
                      yAxisId="impressions"
                      stroke={IMPRESSIONS_COLOR}
                      fill={IMPRESSIONS_COLOR}
                      fillOpacity={0.25}
                      strokeWidth={1.5}
                      animationDuration={1200}
                      animationEasing="ease-out"
                    />
                    <Area
                      type="monotone"
                      dataKey="clicks"
                      yAxisId="clicks"
                      stroke={CLICKS_COLOR}
                      fill={CLICKS_COLOR}
                      fillOpacity={0.35}
                      strokeWidth={1.5}
                      animationDuration={1200}
                      animationEasing="ease-out"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </Reveal>
          )}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <Reveal delay={0.16} className="action-card p-6 lg:col-span-2">
              <p className="font-label text-ares-primary">Top pages in AI answers</p>
              {data.topPages.length > 0 ? (
                <table className="mt-4 w-full text-[12px] font-light">
                  <thead>
                    <tr className="border-b border-ares-border text-left font-label text-ares-muted">
                      <th className="pb-2 pr-3">Page</th>
                      <th className="pb-2 pr-3 text-right">Clicks</th>
                      <th className="pb-2 pr-3 text-right">Impressions</th>
                      <th className="pb-2 text-right">CTR</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.topPages.map((p) => (
                      <tr key={p.page} className="border-b border-ares-border2 last:border-0">
                        <td
                          className="max-w-[260px] truncate py-2 pr-3 text-ares-secondarytext"
                          title={p.page}
                        >
                          {pagePath(p.page)}
                        </td>
                        <td className="py-2 pr-3 text-right font-normal text-ares-primary">
                          {p.clicks.toLocaleString()}
                        </td>
                        <td className="py-2 pr-3 text-right text-ares-secondarytext">
                          {p.impressions.toLocaleString()}
                        </td>
                        <td className="py-2 text-right text-ares-muted">{fmtPct(p.ctr)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="mt-4 text-[12px] font-light text-ares-muted">
                  No page-level AI impressions in this period.
                </p>
              )}
            </Reveal>

            <Reveal delay={0.2} className="action-card p-6">
              <p className="font-label text-ares-primary">Devices</p>
              {data.byDevice.length > 0 ? (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {data.byDevice.map((d) => (
                    <span key={d.device} className="badge-pill text-ares-secondarytext">
                      {deviceLabel(d.device)}
                      <span className="font-normal text-ares-primary">
                        {d.clicks.toLocaleString()} clicks
                      </span>
                    </span>
                  ))}
                </div>
              ) : (
                <p className="mt-3 text-[12px] font-light text-ares-muted">No device data.</p>
              )}

              <p className="font-label mt-6 text-ares-primary">Countries</p>
              {data.byCountry.length > 0 ? (
                <ul className="mt-3 space-y-2">
                  {data.byCountry.slice(0, 8).map((c) => {
                    const max = Math.max(1, ...data.byCountry.map((x) => x.impressions));
                    return (
                      <li key={c.country}>
                        <div className="flex items-baseline justify-between gap-3 text-[12px] font-light">
                          <span className="text-ares-secondarytext">
                            {c.country.toUpperCase()}
                          </span>
                          <span className="font-normal text-ares-primary">
                            {c.impressions.toLocaleString()} impr
                          </span>
                        </div>
                        <div className="mt-1 h-[6px] w-full rounded-ares bg-ares-secondary/40">
                          <div
                            className="h-full rounded-ares transition-[width] duration-700"
                            style={{
                              width: `${Math.round((c.impressions / max) * 100)}%`,
                              background: IMPRESSIONS_COLOR,
                            }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="mt-3 text-[12px] font-light text-ares-muted">No country data.</p>
              )}
            </Reveal>
          </div>
        </>
      )}

      <p className="flex items-start gap-1.5 text-[11px] font-light leading-snug text-ares-muted">
        <Icon
          icon={icons.infoCircle}
          width={13}
          height={13}
          className="mt-[1px] shrink-0 text-ares-primary"
        />
        <span>
          Google provides AI-surface data from May 18, 2026 onward, grouped by page, country,
          device, and date — not by query. For query-level gaps, see{' '}
          <Link
            to="/app/citations"
            className="text-ares-primary underline-offset-2 hover:underline"
          >
            Citation Gaps
          </Link>
          .
        </span>
      </p>
    </section>
  );
}
