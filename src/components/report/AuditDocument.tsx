import { useMemo, type ReactNode } from 'react';
import { Icon } from '@iconify/react';
import {
  Bar,
  BarChart,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { icons } from '@/lib/icons';
import type {
  AuditActionItem,
  AuditFirstParty,
  AiReadiness,
  InitialAuditPayload,
} from '@db/schema';

/**
 * AuditDocument — the branded Initial Audit report ($399 deliverable).
 *
 * One shared renderer for the HQ review modal (staff preview) and the client
 * portal audit view. Pure presentational: it renders a frozen
 * InitialAuditPayload snapshot, so the delivered document never drifts.
 *
 * Print: the injected @media print CSS flattens the document to white paper,
 * hides all buttons/chrome, and page-breaks between major sections so the
 * browser's "Save as PDF" produces a clean document.
 */

const NAVY = '#07161D';
const INK = '#10242D';
const ICY = '#BDEAFF';
const SIGNAL = '#83D6FA';
const EDITORIAL = '#3289AE';
const CLOUD = '#F8FBFC';
const GREEN = '#1B7F4B';
const AMBER = '#B0815B';
const RED = '#B3261E';
const GRAY = '#8A9BA3';

const PRINT_CSS = `
@media print {
  body { background: #ffffff !important; }
  aside, header, .audit-no-print { display: none !important; }
  main { padding: 0 !important; }
  main > div { max-width: none !important; }
  div[class*="lg:ml-"] { margin-left: 0 !important; }
  .audit-doc { box-shadow: none !important; border: none !important; max-width: none !important; margin: 0 !important; }
  .audit-section { page-break-inside: avoid; }
  .audit-page-break { page-break-before: always; }
  .audit-cover { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
}
`;

// ─── Small atoms ─────────────────────────────────────────────────────────────

function SectionHeading({ icon, kicker, title }: { icon: unknown; kicker: string; title: string }) {
  return (
    <div className="mb-4 flex items-center gap-3">
      <span
        className="flex h-9 w-9 items-center justify-center rounded-ares border"
        style={{ borderColor: ICY, backgroundColor: CLOUD, color: EDITORIAL }}
      >
        <Icon icon={icon as never} width={18} height={18} />
      </span>
      <div>
        <p className="font-label" style={{ color: EDITORIAL }}>{kicker}</p>
        <h2 className="font-display text-[20px]" style={{ color: NAVY }}>{title}</h2>
      </div>
    </div>
  );
}

function Chip({ color, children }: { color: string; children: ReactNode }) {
  return (
    <span
      className="inline-flex items-center gap-1 rounded-ares border px-2 py-0.5 text-[10px] font-medium"
      style={{ borderColor: color, color }}
    >
      {children}
    </span>
  );
}

/** Radial score dial (pure SVG — prints cleanly). */
function ScoreDial({ score, size = 132, light = false }: { score: number | null; size?: number; light?: boolean }) {
  const stroke = 10;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const pct = score === null ? 0 : Math.max(0, Math.min(100, score)) / 100;
  const track = light ? 'rgba(189,234,255,0.25)' : ICY;
  const bar = light ? SIGNAL : EDITORIAL;
  return (
    <div className="relative" style={{ width: size, height: size }}>
      <svg width={size} height={size}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={track} strokeWidth={stroke} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={bar}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={`${c * pct} ${c}`}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="font-display-num" style={{ color: light ? '#FFFFFF' : NAVY, fontSize: size * 0.26 }}>
          {score === null ? '—' : score}
        </span>
        <span className="text-[10px]" style={{ color: light ? SIGNAL : INK }}>/100</span>
      </div>
    </div>
  );
}

/** Minimal Markdown renderer for content briefs (headings, lists, bold). */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') ? (
      <strong key={`${keyPrefix}-${i}`} style={{ color: NAVY }}>{part.slice(2, -2)}</strong>
    ) : (
      <span key={`${keyPrefix}-${i}`}>{part}</span>
    ),
  );
}

function Markdown({ markdown }: { markdown: string }) {
  const blocks = useMemo(() => {
    const out: ReactNode[] = [];
    let list: { ordered: boolean; items: string[] } | null = null;
    const flush = (key: string) => {
      if (!list) return;
      const items = list.items.map((item, i) => (
        <li key={i} className="leading-relaxed">{renderInline(item, `${key}-${i}`)}</li>
      ));
      out.push(
        list.ordered ? (
          <ol key={key} className="mb-3 list-decimal space-y-1 pl-5">{items}</ol>
        ) : (
          <ul key={key} className="mb-3 list-disc space-y-1 pl-5">{items}</ul>
        ),
      );
      list = null;
    };
    markdown.split(/\r?\n/).forEach((raw, idx) => {
      const line = raw.trimEnd();
      const key = `b${idx}`;
      const bullet = /^[-*]\s+(.*)$/.exec(line.trim());
      const numbered = /^\d+[.)]\s+(.*)$/.exec(line.trim());
      if (bullet) {
        if (!list || list.ordered) { flush(key); list = { ordered: false, items: [] }; }
        list.items.push(bullet[1]);
        return;
      }
      if (numbered && /^\s*\d+[.)]/.test(line)) {
        if (!list || !list.ordered) { flush(key); list = { ordered: true, items: [] }; }
        list.items.push(numbered[1]);
        return;
      }
      flush(key);
      if (!line.trim()) return;
      const h = /^(#{1,4})\s+(.*)$/.exec(line.trim());
      if (h) {
        const level = h[1].length;
        out.push(
          <p
            key={key}
            className={level <= 2 ? 'mb-2 mt-4 text-[14px] font-semibold' : 'mb-1.5 mt-3 text-[12px] font-semibold'}
            style={{ color: NAVY }}
          >
            {renderInline(h[2], key)}
          </p>,
        );
        return;
      }
      if (/^\*.*\*$/.test(line.trim())) {
        out.push(
          <p key={key} className="mb-2 text-[10px] italic" style={{ color: GRAY }}>
            {line.trim().replace(/^\*|\*$/g, '')}
          </p>,
        );
        return;
      }
      out.push(
        <p key={key} className="mb-2 leading-relaxed">{renderInline(line, key)}</p>,
      );
    });
    flush('end');
    return out;
  }, [markdown]);
  return <div className="text-[12px] font-light" style={{ color: INK }}>{blocks}</div>;
}

// ─── Section: AI visibility ──────────────────────────────────────────────────

const STATUS_META: Record<string, { label: string; color: string }> = {
  cited: { label: 'Cited', color: GREEN },
  mentioned: { label: 'Mentioned', color: EDITORIAL },
  absent: { label: 'Not cited', color: RED },
  no_aio: { label: 'No AI answer', color: GRAY },
};

function VisibilitySection({ data }: { data: InitialAuditPayload['aiVisibility'] }) {
  const chartData = [
    { name: 'Cited', value: data.summary.cited, color: GREEN },
    { name: 'Mentioned', value: data.summary.mentioned, color: EDITORIAL },
    { name: 'Not cited', value: data.summary.absent, color: RED },
    { name: 'No AI answer', value: data.summary.noAio, color: GRAY },
  ].filter((d) => d.value > 0);

  if (data.state !== 'ok') {
    return (
      <div className="rounded-ares border p-4 text-[12px] font-light" style={{ borderColor: ICY, color: INK }}>
        <p className="flex items-start gap-2">
          <Icon icon={icons.infoCircle} width={14} height={14} className="mt-0.5 shrink-0" style={{ color: GRAY }} />
          <span>{data.note ?? 'The AI visibility check could not run for this audit.'}</span>
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {data.note && (
        <p className="rounded-ares border p-3 text-[11px] font-light" style={{ borderColor: ICY, backgroundColor: CLOUD, color: INK }}>
          {data.note}
        </p>
      )}
      <div className="grid gap-4 md:grid-cols-[auto_1fr]">
        <div className="flex items-center justify-center rounded-ares border p-4" style={{ borderColor: ICY }}>
          <div className="flex flex-col items-center gap-1">
            <ScoreDial score={data.score} size={110} />
            <p className="text-center text-[10px] font-light" style={{ color: GRAY }}>
              {data.score === null ? 'No AI answers yet' : 'AI answer visibility'}
            </p>
          </div>
        </div>
        <div className="rounded-ares border p-4" style={{ borderColor: ICY }}>
          <p className="font-label mb-2" style={{ color: EDITORIAL }}>Query verdicts</p>
          {chartData.length > 0 ? (
            <div className="audit-no-print" style={{ width: '100%', height: 120 }}>
              <ResponsiveContainer>
                <PieChart>
                  <Pie data={chartData} dataKey="value" nameKey="name" innerRadius={30} outerRadius={52} strokeWidth={0}>
                    {chartData.map((d) => (
                      <Cell key={d.name} fill={d.color} />
                    ))}
                  </Pie>
                  <Tooltip />
                </PieChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <p className="text-[11px] font-light" style={{ color: GRAY }}>No query verdicts recorded.</p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <Chip color={GREEN}>Cited: {data.summary.cited}</Chip>
            <Chip color={EDITORIAL}>Mentioned: {data.summary.mentioned}</Chip>
            <Chip color={RED}>Not cited: {data.summary.absent}</Chip>
            <Chip color={GRAY}>No AI answer: {data.summary.noAio}</Chip>
          </div>
        </div>
      </div>

      <table className="w-full border-collapse">
        <thead>
          <tr>
            {['Buyer query', 'Verdict', 'Cited instead'].map((h) => (
              <th
                key={h}
                className="border-b pb-2 text-left font-label"
                style={{ borderColor: ICY, color: EDITORIAL }}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row) => {
            const meta = STATUS_META[row.status] ?? STATUS_META.no_aio;
            const others = row.citedDomains.map((d) => d.domain).slice(0, 4);
            return (
              <tr key={row.keyword}>
                <td className="border-b py-2 pr-3 text-[12px] font-light" style={{ borderColor: ICY, color: INK }}>
                  {row.keyword}
                </td>
                <td className="border-b py-2 pr-3 whitespace-nowrap" style={{ borderColor: ICY }}>
                  <Chip color={meta.color}>{meta.label}</Chip>
                </td>
                <td className="border-b py-2 text-[11px] font-light" style={{ borderColor: ICY, color: GRAY }}>
                  {others.length > 0 ? others.join(', ') : '—'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="text-[10px] font-light" style={{ color: GRAY }}>
        {data.keywordsSource === 'category_templates'
          ? 'Checked against category-template buyer queries (keywords not yet configured in the portal).'
          : 'Checked against the buyer queries tracked for your business.'}
        {data.checkedAt ? ` Checked ${new Date(data.checkedAt).toLocaleString('en-US')}.` : ''}
      </p>
    </div>
  );
}

// ─── Section: competitor leaderboard ─────────────────────────────────────────

function CompetitorSection({ data }: { data: InitialAuditPayload['competitorLeaderboard'] }) {
  if (data.googleKeptCitations) {
    return (
      <div className="rounded-ares border p-4" style={{ borderColor: ICY, backgroundColor: CLOUD }}>
        <p className="mb-1 text-[13px] font-semibold" style={{ color: NAVY }}>
          Google kept every citation for itself.
        </p>
        <p className="text-[12px] font-light leading-relaxed" style={{ color: INK }}>
          In these AI answers, Google didn't cite a single business website — every reference pointed
          to its own properties (Maps and Business Profiles). In your market, AI visibility runs
          through your <strong>Google Business Profile first, your website second</strong> — a layer
          most local businesses haven't optimized yet. That's the opening.
        </p>
      </div>
    );
  }
  if (data.state !== 'ok' || data.rows.length === 0) {
    return (
      <p className="text-[12px] font-light" style={{ color: GRAY }}>
        No competitor domains were cited in the checked AI answers.
      </p>
    );
  }
  const chartData = data.rows.slice(0, 8).map((r) => ({ domain: r.domain, citations: r.citationCount }));
  return (
    <div className="space-y-4">
      <div className="audit-no-print rounded-ares border p-4" style={{ borderColor: ICY, width: '100%', height: 200 }}>
        <ResponsiveContainer>
          <BarChart data={chartData} layout="vertical" margin={{ left: 12, right: 16 }}>
            <XAxis type="number" allowDecimals={false} tick={{ fontSize: 10, fill: GRAY }} />
            <YAxis type="category" dataKey="domain" width={150} tick={{ fontSize: 10, fill: INK }} />
            <Tooltip />
            <Bar dataKey="citations" fill={EDITORIAL} radius={[0, 2, 2, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      <table className="w-full border-collapse">
        <thead>
          <tr>
            {['Domain', 'Citations', 'Cited pages', 'Example cited page'].map((h) => (
              <th key={h} className="border-b pb-2 text-left font-label" style={{ borderColor: ICY, color: EDITORIAL }}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row) => (
            <tr key={row.domain}>
              <td className="border-b py-2 pr-3 text-[12px] font-medium" style={{ borderColor: ICY, color: NAVY }}>
                {row.domain}
              </td>
              <td className="border-b py-2 pr-3 font-display-num text-[12px]" style={{ borderColor: ICY, color: EDITORIAL }}>
                {row.citationCount}
              </td>
              <td className="border-b py-2 pr-3 font-display-num text-[12px]" style={{ borderColor: ICY, color: INK }}>
                {row.uniqueUrls}
              </td>
              <td className="border-b py-2 text-[11px] font-light" style={{ borderColor: ICY, color: GRAY }}>
                {row.sampleTitle || '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─── Section: first-party data ───────────────────────────────────────────────

function FirstPartyCard({
  icon,
  title,
  section,
  children,
}: {
  icon: unknown;
  title: string;
  section: { connected: boolean; unlocks: string; note?: string };
  children?: ReactNode;
}) {
  const hasData = section.connected && children;
  return (
    <div className="audit-section rounded-ares border p-4" style={{ borderColor: ICY, backgroundColor: '#FFFFFF' }}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="flex items-center gap-2 text-[12px] font-semibold" style={{ color: NAVY }}>
          <Icon icon={icon as never} width={15} height={15} style={{ color: EDITORIAL }} />
          {title}
        </p>
        <Chip color={section.connected ? GREEN : GRAY}>{section.connected ? 'Connected' : 'Not connected'}</Chip>
      </div>
      {hasData ? (
        children
      ) : (
        <p className="text-[11px] font-light leading-relaxed" style={{ color: GRAY }}>
          {section.note ??
            (section.connected
              ? 'No data available for this period yet.'
              : section.unlocks)}
        </p>
      )}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="font-label" style={{ color: GRAY }}>{label}</p>
      <p className="font-display-num text-[18px]" style={{ color: EDITORIAL }}>{value}</p>
    </div>
  );
}

const fmt = (n: number) => n.toLocaleString('en-US');

function FirstPartySection({ data }: { data: AuditFirstParty }) {
  const { gsc, ga4, gbp, gscAiSurfaces } = data;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <FirstPartyCard icon={icons.magnifer} title="Google Search Console — last 28 days" section={gsc}>
        {gsc.data && (
          <div className="space-y-2">
            <div className="flex gap-6">
              <Metric label="Clicks" value={fmt(gsc.data.clicks)} />
              <Metric label="Impressions" value={fmt(gsc.data.impressions)} />
              <Metric label="CTR" value={`${(gsc.data.ctr * 100).toFixed(1)}%`} />
            </div>
            {gsc.data.topPages.length > 0 && (
              <div>
                <p className="font-label mb-1" style={{ color: GRAY }}>Top pages</p>
                <ul className="space-y-0.5">
                  {gsc.data.topPages.slice(0, 5).map((p) => (
                    <li key={p.page} className="flex justify-between gap-3 text-[11px] font-light" style={{ color: INK }}>
                      <span className="truncate">{p.page}</span>
                      <span className="shrink-0" style={{ color: GRAY }}>{fmt(p.clicks)} clicks</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </FirstPartyCard>

      <FirstPartyCard icon={icons.chart2} title="Google Analytics 4 — last 28 days" section={ga4}>
        {ga4.data && (
          <div className="space-y-2">
            <Metric label="Sessions" value={fmt(ga4.data.sessions)} />
            {ga4.data.topChannels.length > 0 && (
              <div>
                <p className="font-label mb-1" style={{ color: GRAY }}>Top channels</p>
                <ul className="space-y-0.5">
                  {ga4.data.topChannels.slice(0, 5).map((c) => (
                    <li key={c.channel} className="flex justify-between gap-3 text-[11px] font-light" style={{ color: INK }}>
                      <span className="truncate">{c.channel}</span>
                      <span className="shrink-0" style={{ color: GRAY }}>{fmt(c.sessions)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </FirstPartyCard>

      <FirstPartyCard icon={icons.mapPoint} title="Google Business Profile — last 28 days" section={gbp}>
        {gbp.data && (
          <div className="flex gap-6">
            <Metric label="Calls" value={fmt(gbp.data.calls)} />
            <Metric label="Directions" value={fmt(gbp.data.directionRequests)} />
            <Metric label="Website clicks" value={fmt(gbp.data.websiteClicks)} />
          </div>
        )}
      </FirstPartyCard>

      <FirstPartyCard icon={icons.radar2} title="AI Overviews & AI Mode (Search Console)" section={gscAiSurfaces}>
        {gscAiSurfaces.data && (
          <div className="space-y-2">
            <div className="flex gap-6">
              <Metric label="AI clicks" value={fmt(gscAiSurfaces.data.clicks)} />
              <Metric label="AI impressions" value={fmt(gscAiSurfaces.data.impressions)} />
              <Metric
                label="AI share of clicks"
                value={
                  gscAiSurfaces.data.overallClicks > 0
                    ? `${((gscAiSurfaces.data.clicks / gscAiSurfaces.data.overallClicks) * 100).toFixed(1)}%`
                    : '—'
                }
              />
            </div>
            {gscAiSurfaces.data.topPages.length > 0 && (
              <div>
                <p className="font-label mb-1" style={{ color: GRAY }}>Pages appearing in AI answers</p>
                <ul className="space-y-0.5">
                  {gscAiSurfaces.data.topPages.slice(0, 5).map((p) => (
                    <li key={p.page} className="flex justify-between gap-3 text-[11px] font-light" style={{ color: INK }}>
                      <span className="truncate">{p.page}</span>
                      <span className="shrink-0" style={{ color: GRAY }}>{fmt(p.impressions)} impr.</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </FirstPartyCard>
    </div>
  );
}

// ─── Section: AI readiness ───────────────────────────────────────────────────

function readinessRows(r: AiReadiness): { label: string; color: string; line: string }[] {
  const rows: { label: string; color: string; line: string }[] = [];
  if (r.robotsTxt.status === 'blocked') {
    rows.push({
      label: 'robots.txt',
      color: RED,
      line: `Your site blocks ${r.robotsTxt.blockedBots.length} AI crawler${r.robotsTxt.blockedBots.length === 1 ? '' : 's'} (${r.robotsTxt.blockedBots.join(', ')}) — they can't cite what they can't read`,
    });
  } else if (r.robotsTxt.status === 'allowed') {
    rows.push({ label: 'robots.txt', color: GREEN, line: 'AI crawlers can read your site' });
  } else if (r.robotsTxt.status === 'no_robots_txt') {
    rows.push({ label: 'robots.txt', color: GREEN, line: 'No robots.txt — AI crawlers default to allowed' });
  } else if (r.robotsTxt.status === 'protected') {
    rows.push({
      label: 'robots.txt',
      color: AMBER,
      line: 'Bot defense detected — your security layer blocks automated readers. It may also block AI crawlers. Worth verifying with your web team.',
    });
  } else {
    rows.push({ label: 'robots.txt', color: GRAY, line: "We couldn't check your robots.txt" });
  }

  if (r.structuredData.status === 'local_schema') {
    rows.push({
      label: 'Structured data',
      color: GREEN,
      line: `${r.structuredData.schemaTypes[0] ?? 'LocalBusiness'} schema found — AI systems can confirm what your business is`,
    });
  } else if (r.structuredData.status === 'other_schema') {
    rows.push({ label: 'Structured data', color: AMBER, line: "Structured data exists but doesn't declare your business type" });
  } else if (r.structuredData.status === 'no_schema') {
    rows.push({ label: 'Structured data', color: RED, line: 'No structured business data found on your homepage' });
  } else if (r.structuredData.status === 'protected') {
    rows.push({ label: 'Structured data', color: AMBER, line: 'Bot defense blocked our read of your homepage — the same defense may block AI crawlers.' });
  } else {
    rows.push({ label: 'Structured data', color: GRAY, line: "We couldn't check your homepage structured data" });
  }

  if (r.llmsTxt.status === 'present') {
    rows.push({ label: 'llms.txt', color: GREEN, line: 'llms.txt found' });
  } else {
    rows.push({
      label: 'llms.txt',
      color: GRAY,
      line: 'No llms.txt yet — a simple file that introduces your business to AI assistants. We create one as part of every Initial Audit (attached to your report email).',
    });
  }
  return rows;
}

function ReadinessSection({ data }: { data: InitialAuditPayload['readiness'] }) {
  if (data.state !== 'ok' || !data.readiness) {
    return (
      <p className="text-[12px] font-light" style={{ color: GRAY }}>
        The readiness checks could not run for this audit.
      </p>
    );
  }
  return (
    <table className="w-full border-collapse">
      <tbody>
        {readinessRows(data.readiness).map((row) => (
          <tr key={row.label}>
            <td className="border-b py-2 pr-2" style={{ borderColor: ICY, width: 16 }}>
              <span className="inline-block h-[9px] w-[9px] rounded-full" style={{ backgroundColor: row.color }} />
            </td>
            <td className="border-b py-2 pr-3 text-[12px] font-semibold whitespace-nowrap" style={{ borderColor: ICY, color: NAVY }}>
              {row.label}
            </td>
            <td className="border-b py-2 text-[12px] font-light" style={{ borderColor: ICY, color: INK }}>
              {row.line}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ─── Section: action plan + next steps + llms.txt + briefs ───────────────────

const PRIORITY_COLOR: Record<AuditActionItem['priority'], string> = {
  high: RED,
  medium: AMBER,
  low: GRAY,
};

function ActionPlanSection({ items }: { items: AuditActionItem[] }) {
  if (items.length === 0) {
    return (
      <p className="text-[12px] font-light" style={{ color: GRAY }}>
        No recommendations — the audit found nothing that needs action.
      </p>
    );
  }
  return (
    <ol className="space-y-3">
      {items.map((item, i) => (
        <li key={i} className="audit-section flex gap-3 rounded-ares border p-4" style={{ borderColor: ICY }}>
          <span className="font-display-num mt-0.5 text-[15px]" style={{ color: EDITORIAL }}>
            {String(i + 1).padStart(2, '0')}
          </span>
          <div className="flex-1">
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <p className="text-[13px] font-semibold" style={{ color: NAVY }}>{item.title}</p>
              <Chip color={PRIORITY_COLOR[item.priority]}>{item.priority}</Chip>
            </div>
            <p className="text-[12px] font-light leading-relaxed" style={{ color: INK }}>{item.detail}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

function LlmsTxtSection({ data }: { data: InitialAuditPayload['llmsTxt'] }) {
  const statusColor =
    data.currentStatus === 'present' ? GREEN : data.currentStatus === 'missing' ? AMBER : GRAY;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Chip color={statusColor}>current status: {data.currentStatus}</Chip>
        <span className="text-[11px] font-light" style={{ color: GRAY }}>{data.note}</span>
      </div>
      {data.content ? (
        <pre
          className="max-h-64 overflow-auto whitespace-pre-wrap rounded-ares border p-4 font-mono text-[11px] leading-relaxed"
          style={{ borderColor: ICY, backgroundColor: CLOUD, color: INK }}
        >
          {data.content}
        </pre>
      ) : (
        <p className="text-[12px] font-light" style={{ color: GRAY }}>
          The llms.txt file could not be generated for this audit.
        </p>
      )}
      <p className="text-[11px] font-light" style={{ color: GRAY }}>
        This file is also attached to your report email — your web team places it at your domain root
        (/llms.txt). We'll confirm placement on the walkthrough call.
      </p>
    </div>
  );
}

function BriefsSection({ data }: { data: InitialAuditPayload['contentBriefs'] }) {
  if (data.state !== 'ok' || data.items.length === 0) {
    return (
      <p className="text-[12px] font-light" style={{ color: GRAY }}>
        {data.note ?? 'No content briefs in this audit.'}
      </p>
    );
  }
  return (
    <div className="space-y-4">
      {data.items.map((brief, i) => (
        <div key={i} className="audit-section rounded-ares border p-4" style={{ borderColor: ICY }}>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <p className="text-[13px] font-semibold" style={{ color: NAVY }}>
              Closing the gap: “{brief.keyword}”
            </p>
            <Chip color={EDITORIAL}>vs {brief.competitorDomain}</Chip>
          </div>
          <Markdown markdown={brief.markdown} />
          {brief.mock && (
            <p className="mt-2 text-[10px] italic" style={{ color: GRAY }}>
              Draft brief — strategy team refines this before the walkthrough.
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

// ─── Cover + document shell ──────────────────────────────────────────────────

function Cover({ audit }: { audit: InitialAuditPayload }) {
  const date = new Date(audit.header.generatedAt).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
  return (
    <div className="audit-cover rounded-t-ares p-8 md:p-10" style={{ backgroundColor: NAVY }}>
      <div className="flex flex-wrap items-start justify-between gap-6">
        <div className="max-w-[420px]">
          <p className="text-[15px] tracking-wide" style={{ color: '#FFFFFF' }}>
            AI Search <span style={{ color: SIGNAL }}>IQ</span>
          </p>
          <p className="font-label mt-6" style={{ color: SIGNAL }}>Initial AI Visibility Audit</p>
          <h1 className="font-display mt-1 text-[30px] leading-tight" style={{ color: '#FFFFFF' }}>
            {audit.header.businessName}
          </h1>
          <p className="mt-2 text-[12px] font-light" style={{ color: ICY }}>
            {audit.header.domain || 'domain on file'} · {audit.header.categoryLabel} · {date}
          </p>
        </div>
        <div className="flex flex-col items-center gap-1">
          <ScoreDial score={audit.header.headlineScore} light />
          <p className="text-center text-[10px]" style={{ color: ICY }}>
            {audit.header.headlineScore === null ? 'Baseline audit' : 'Headline AI visibility score'}
          </p>
        </div>
      </div>
    </div>
  );
}

export default function AuditDocument({
  audit,
  variant = 'portal',
  showPrintButton = true,
}: {
  audit: InitialAuditPayload;
  /** 'hq' reveals internal meta (audit cost, section coverage). */
  variant?: 'portal' | 'hq';
  showPrintButton?: boolean;
}) {
  const date = new Date(audit.header.generatedAt).toLocaleString('en-US');
  return (
    <div
      className="audit-doc mx-auto max-w-[860px] rounded-ares border font-body"
      style={{ borderColor: ICY, backgroundColor: '#FFFFFF', color: INK }}
    >
      <style>{PRINT_CSS}</style>

      <Cover audit={audit} />

      <div className="space-y-10 p-6 md:p-10">
        {/* Toolbar (screen only) */}
        {showPrintButton && (
          <div className="audit-no-print flex items-center justify-between gap-3">
            <p className="text-[11px] font-light" style={{ color: GRAY }}>
              Generated {date} · {audit.meta.sectionsWithData} of {audit.meta.sectionsTotal} sections with live data
              {variant === 'hq' ? ` · DataForSEO cost $${audit.meta.auditCost.toFixed(4)}` : ''}
            </p>
            <button type="button" onClick={() => window.print()} className="btn-primary !px-3 !py-2 text-[11px]">
              <Icon icon={icons.downloadMinimalistic} width={13} height={13} />
              Download / Print PDF
            </button>
          </div>
        )}

        {/* Executive summary */}
        <section className="audit-section">
          <SectionHeading icon={icons.documentText} kicker="01 · Summary" title="Executive summary" />
          <p className="text-[13px] font-light leading-relaxed" style={{ color: INK }}>
            {audit.executiveSummary}
          </p>
        </section>

        {/* AI visibility */}
        <section className="audit-section audit-page-break">
          <SectionHeading icon={icons.eye} kicker="02 · Visibility" title="Where AI answers include you — and where they don't" />
          <VisibilitySection data={audit.aiVisibility} />
        </section>

        {/* Competitor leaderboard */}
        <section className="audit-section">
          <SectionHeading icon={icons.usersGroupRounded} kicker="03 · Competitors" title="Who gets cited instead of you" />
          <CompetitorSection data={audit.competitorLeaderboard} />
        </section>

        {/* Content briefs */}
        <section className="audit-section audit-page-break">
          <SectionHeading icon={icons.pen} kicker="04 · Content" title="Content briefs — how to take the citation" />
          <BriefsSection data={audit.contentBriefs} />
        </section>

        {/* First-party data */}
        <section className="audit-section audit-page-break">
          <SectionHeading icon={icons.plugCircle} kicker="05 · First-party data" title="Your Google data, connected" />
          <FirstPartySection data={audit.firstParty} />
        </section>

        {/* AI readiness */}
        <section className="audit-section">
          <SectionHeading icon={icons.shieldCheck} kicker="06 · Readiness" title="Can AI systems read your site?" />
          <ReadinessSection data={audit.readiness} />
        </section>

        {/* llms.txt deliverable */}
        <section className="audit-section">
          <SectionHeading icon={icons.documentText} kicker="07 · Deliverable" title="Your llms.txt" />
          <LlmsTxtSection data={audit.llmsTxt} />
        </section>

        {/* Action plan */}
        <section className="audit-section audit-page-break">
          <SectionHeading icon={icons.target} kicker="08 · Action plan" title="What to do, in priority order" />
          <ActionPlanSection items={audit.actionPlan} />
        </section>

        {/* Next steps */}
        <section className="audit-section">
          <SectionHeading icon={icons.arrowRight} kicker="09 · Next steps" title={audit.nextSteps.title} />
          <ol className="mb-4 list-decimal space-y-2 pl-5">
            {audit.nextSteps.items.map((item, i) => (
              <li key={i} className="text-[12px] font-light leading-relaxed" style={{ color: INK }}>
                {item}
              </li>
            ))}
          </ol>
          <div className="rounded-ares border p-4" style={{ borderColor: SIGNAL, backgroundColor: CLOUD }}>
            <p className="flex items-start gap-2 text-[12px] font-light leading-relaxed" style={{ color: INK }}>
              <Icon icon={icons.graphUp} width={15} height={15} className="mt-0.5 shrink-0" style={{ color: EDITORIAL }} />
              <span>{audit.nextSteps.growthNote}</span>
            </p>
          </div>
        </section>

        {/* Footer */}
        <footer className="border-t pt-4" style={{ borderColor: ICY }}>
          <p className="text-[10px] font-light" style={{ color: GRAY }}>
            AI Search IQ · Initial AI Visibility Audit · {audit.header.businessName} · Generated {date}.
            This document is a point-in-time snapshot; AI answers change as models and markets move.
          </p>
        </footer>
      </div>
    </div>
  );
}
