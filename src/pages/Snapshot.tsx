import { useEffect, useMemo, useState } from 'react';
import { Icon } from '@iconify/react';
import { trpc } from '@/providers/trpc';
import { icons } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { BUSINESS_CATEGORIES, BUSINESS_CATEGORY_LABELS, type BusinessCategory } from '@contracts/constants';

/**
 * Free AI Visibility Snapshot (/snapshot) — public lead magnet.
 * Three states: input form → running stepper → results. Results reveal the
 * score, per-query verdicts and ONE cited competitor for free; the full
 * competitor list unlocks via email (sent by Resend + shown in-page).
 */

type Phase = 'form' | 'running' | 'results';

interface AiReadiness {
  robotsTxt: {
    status: 'blocked' | 'allowed' | 'no_robots_txt' | 'protected' | 'unknown';
    blockedBots: string[];
    note: string;
  };
  structuredData: {
    status: 'local_schema' | 'other_schema' | 'no_schema' | 'protected' | 'unknown';
    schemaTypes: string[];
    note: string;
  };
  llmsTxt: { status: 'present' | 'missing' | 'unknown'; note: string };
  checkedAt: string;
}

interface FreeResults {
  runId: number;
  domain: string;
  score: number | null;
  results: { query: string; aioPresent: boolean; cited: boolean }[];
  topCompetitor: string | null;
  /** AI Readiness checks — the FREE-tier teaser (robots.txt, JSON-LD, llms.txt). */
  readiness: AiReadiness;
}

interface UnlockedResults {
  competitors: { domain: string; citedIn: number }[];
  results: { query: string; aioPresent: boolean; cited: boolean; citedDomains: string[] }[];
  googleKeptCitations?: boolean;
  readiness?: AiReadiness | null;
}

const STEPS = [
  'Generating buyer questions…',
  'Checking Google AI answers…',
  'Scoring your visibility…',
] as const;

const SIGNAL = '#83D6FA';

function trpcCode(err: unknown): string | null {
  return (err as { data?: { code?: string } } | null)?.data?.code ?? null;
}

export default function Snapshot() {
  const [phase, setPhase] = useState<Phase>('form');
  const [domain, setDomain] = useState('');
  const [category, setCategory] = useState<BusinessCategory | ''>('');
  const [city, setCity] = useState('');
  const [formError, setFormError] = useState('');
  const [runError, setRunError] = useState<{ message: string; code: string | null } | null>(null);
  const [free, setFree] = useState<FreeResults | null>(null);
  const [unlocked, setUnlocked] = useState<UnlockedResults | null>(null);
  const [visibleQueries, setVisibleQueries] = useState(0);

  const run = trpc.snapshot.runSnapshot.useMutation({
    onSuccess: (data) => {
      setFree(data);
      setRunError(null);
    },
    onError: (err) => {
      setRunError({ message: err.message, code: trpcCode(err) });
      setPhase('form');
    },
  });

  // Watch-it-work stepper: cycle steps while the single run call is in flight.
  const [stepIdx, setStepIdx] = useState(0);
  useEffect(() => {
    if (phase !== 'running' || free) return;
    const t = window.setInterval(() => setStepIdx((i) => Math.min(i + 1, STEPS.length - 1)), 2600);
    return () => window.clearInterval(t);
  }, [phase, free]);

  // Once data lands, stagger per-query rows in for the "watch it work" feel.
  useEffect(() => {
    if (!free) return;
    let i = 0;
    const t = window.setInterval(() => {
      i += 1;
      setVisibleQueries(i);
      if (i >= free.results.length) {
        window.clearInterval(t);
        window.setTimeout(() => setPhase('results'), 500);
      }
    }, 450);
    return () => window.clearInterval(t);
  }, [free]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    if (!domain.trim()) return setFormError('Enter your business domain — like yourbusiness.com');
    if (!category) return setFormError('Pick the category closest to your business.');
    setFree(null);
    setUnlocked(null);
    setStepIdx(0);
    setVisibleQueries(0);
    setPhase('running');
    run.mutate({ domain: domain.trim(), category, city: city.trim() || undefined });
  };

  const reset = () => {
    setPhase('form');
    setFree(null);
    setUnlocked(null);
    setRunError(null);
    setDomain('');
    setCity('');
  };

  return (
    <div className="min-h-[100dvh] bg-[#07161D] px-4 py-16 text-white sm:py-24">
      <div className="mx-auto w-full max-w-2xl">
        {/* Brand + headline */}
        <div className="flex flex-col items-center text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-[2px] bg-[#10242D]">
            <Icon icon={icons.radar2} width={24} height={24} className="text-[#83D6FA]" />
          </div>
          <p className="mt-4 text-[11px] font-medium uppercase tracking-[0.14em] text-[#83D6FA]">
            Free AI Visibility Snapshot
          </p>
          <h1 className="mt-3 max-w-xl text-[26px] font-semibold leading-snug sm:text-[32px]">
            Is Google's AI recommending you — or your competitors?
          </h1>
          <p className="mt-3 max-w-md text-[13px] font-light leading-relaxed text-[#BDEAFF]/70">
            We run 5 real buyer questions through Google's AI answers and check who gets cited.
            Free, no sign-up, about 30 seconds.
          </p>
        </div>

        {phase === 'form' && (
          <form
            onSubmit={handleSubmit}
            className="mt-10 space-y-4 rounded-[2px] border border-[#BDEAFF]/20 bg-[#0B1A21] p-6 sm:p-8"
          >
            <div className="space-y-2">
              <label htmlFor="snapshot-domain" className="text-[12px] font-medium uppercase tracking-[0.04em] text-[#BDEAFF]/80">
                Your domain
              </label>
              <input
                id="snapshot-domain"
                type="text"
                inputMode="url"
                autoComplete="url"
                placeholder="yourbusiness.com"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                className="h-11 w-full rounded-[2px] border border-[#BDEAFF]/20 bg-[#10242D] px-3 text-sm text-white outline-none placeholder:text-[#BDEAFF]/30 focus:border-[#83D6FA]"
              />
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <label htmlFor="snapshot-category" className="text-[12px] font-medium uppercase tracking-[0.04em] text-[#BDEAFF]/80">
                  Business category
                </label>
                <select
                  id="snapshot-category"
                  value={category}
                  onChange={(e) => setCategory(e.target.value as BusinessCategory | '')}
                  className="h-11 w-full rounded-[2px] border border-[#BDEAFF]/20 bg-[#10242D] px-3 text-sm text-white outline-none focus:border-[#83D6FA]"
                >
                  <option value="" disabled>
                    Select a category…
                  </option>
                  {BUSINESS_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {BUSINESS_CATEGORY_LABELS[c]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <label htmlFor="snapshot-city" className="text-[12px] font-medium uppercase tracking-[0.04em] text-[#BDEAFF]/80">
                  City / region <span className="normal-case text-[#BDEAFF]/40">(optional)</span>
                </label>
                <input
                  id="snapshot-city"
                  type="text"
                  placeholder="Austin, TX"
                  value={city}
                  onChange={(e) => setCity(e.target.value)}
                  className="h-11 w-full rounded-[2px] border border-[#BDEAFF]/20 bg-[#10242D] px-3 text-sm text-white outline-none placeholder:text-[#BDEAFF]/30 focus:border-[#83D6FA]"
                />
              </div>
            </div>

            {(formError || runError) && (
              <p className="flex items-start gap-1.5 text-[12px] font-light leading-relaxed text-red-300">
                <Icon icon={icons.dangerTriangle} width={14} height={14} className="mt-0.5 shrink-0" />
                <span>
                  {formError || runError?.message}
                  {!formError && runError && runError.code !== 'TOO_MANY_REQUESTS' && (
                    <> — please try again.</>
                  )}
                </span>
              </p>
            )}

            <button
              type="submit"
              className="flex h-11 w-full items-center justify-center gap-2 rounded-[2px] bg-[#3289AE] text-sm font-medium text-white transition-colors hover:bg-[#256B8C]"
            >
              Run my free snapshot
              <Icon icon={icons.arrowRight} width={16} height={16} />
            </button>
            <p className="text-center text-[11px] font-light text-[#BDEAFF]/40">
              Live Google data · no account needed · we never store your password
            </p>
          </form>
        )}

        {phase === 'running' && (
          <div className="mt-10 rounded-[2px] border border-[#BDEAFF]/20 bg-[#0B1A21] p-6 sm:p-8">
            <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#83D6FA]">
              Watch it work
            </p>
            <ul className="mt-4 space-y-3">
              {STEPS.map((s, i) => {
                const done = free ? true : i < stepIdx;
                const active = !free && i === stepIdx;
                return (
                  <li key={s} className="flex items-center gap-3">
                    <span
                      className={cn(
                        'flex h-6 w-6 items-center justify-center rounded-full border',
                        done
                          ? 'border-[#83D6FA] bg-[#83D6FA]/15 text-[#83D6FA]'
                          : active
                            ? 'border-[#83D6FA]/60 text-[#83D6FA]'
                            : 'border-[#BDEAFF]/20 text-[#BDEAFF]/30'
                      )}
                    >
                      {done ? (
                        <Icon icon={icons.checkCircle} width={14} height={14} />
                      ) : active ? (
                        <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-[#83D6FA]/30 border-t-[#83D6FA]" />
                      ) : (
                        <span className="h-1.5 w-1.5 rounded-full bg-current" />
                      )}
                    </span>
                    <span
                      className={cn(
                        'text-[13px] font-light',
                        done || active ? 'text-white' : 'text-[#BDEAFF]/40'
                      )}
                    >
                      {s}
                    </span>
                  </li>
                );
              })}
            </ul>

            {free && (
              <ul className="mt-6 space-y-2 border-t border-[#BDEAFF]/10 pt-5">
                {free.results.slice(0, visibleQueries).map((r) => (
                  <li key={r.query} className="flex items-center justify-between gap-3 text-[12px]">
                    <span className="truncate font-light text-[#BDEAFF]/80">“{r.query}”</span>
                    <VerdictChip result={r} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {phase === 'results' && free && (
          <ResultsView
            free={free}
            unlocked={unlocked}
            onUnlocked={setUnlocked}
            onReset={reset}
          />
        )}
      </div>
    </div>
  );
}

function VerdictChip({ result }: { result: { aioPresent: boolean; cited: boolean } }) {
  if (!result.aioPresent) {
    return (
      <span className="shrink-0 rounded-[2px] border border-[#BDEAFF]/20 px-2 py-0.5 text-[10px] font-light text-[#BDEAFF]/50">
        No AI answer
      </span>
    );
  }
  return result.cited ? (
    <span className="flex shrink-0 items-center gap-1 rounded-[2px] border border-emerald-400/40 bg-emerald-400/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
      <Icon icon={icons.checkCircle} width={11} height={11} /> Cited
    </span>
  ) : (
    <span className="flex shrink-0 items-center gap-1 rounded-[2px] border border-red-400/40 bg-red-400/10 px-2 py-0.5 text-[10px] font-medium text-red-300">
      <Icon icon={icons.closeCircle} width={11} height={11} /> Not cited
    </span>
  );
}

function ScoreDial({ score }: { score: number }) {
  const r = 52;
  const circ = 2 * Math.PI * r;
  const filled = (score / 100) * circ;
  const tone = score >= 60 ? '#34D399' : score >= 30 ? SIGNAL : '#F87171';
  return (
    <div className="relative h-36 w-36">
      <svg viewBox="0 0 120 120" className="h-full w-full -rotate-90">
        <circle cx="60" cy="60" r={r} fill="none" stroke="#10242D" strokeWidth="10" />
        <circle
          cx="60"
          cy="60"
          r={r}
          fill="none"
          stroke={tone}
          strokeWidth="10"
          strokeLinecap="butt"
          strokeDasharray={`${filled} ${circ - filled}`}
          className="transition-[stroke-dasharray] duration-1000"
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-[34px] font-semibold leading-none" style={{ color: tone }}>
          {score}
        </span>
        <span className="mt-1 text-[10px] font-light uppercase tracking-[0.12em] text-[#BDEAFF]/50">
          / 100
        </span>
      </div>
    </div>
  );
}

type ChipTone = 'pass' | 'warn' | 'fail' | 'unknown';

const CHIP_STYLES: Record<ChipTone, string> = {
  pass: 'border-emerald-400/40 bg-emerald-400/10 text-emerald-300',
  warn: 'border-amber-400/40 bg-amber-400/10 text-amber-300',
  fail: 'border-red-400/40 bg-red-400/10 text-red-300',
  unknown: 'border-[#BDEAFF]/20 bg-[#BDEAFF]/5 text-[#BDEAFF]/50',
};

const CHIP_ICON: Record<ChipTone, typeof icons.checkCircle> = {
  pass: icons.checkCircle,
  warn: icons.dangerTriangle,
  fail: icons.closeCircle,
  unknown: icons.dangerTriangle,
};

/** One readiness check chip: label + status + one-line "why it matters". */
function ReadinessChip({ label, tone, statusLabel, line }: {
  label: string;
  tone: ChipTone;
  statusLabel: string;
  line: string;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-[2px] border border-[#BDEAFF]/15 bg-[#10242D] p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-white">{label}</span>
        <span
          className={cn(
            'flex shrink-0 items-center gap-1 rounded-[2px] border px-2 py-0.5 text-[10px] font-medium',
            CHIP_STYLES[tone]
          )}
        >
          <Icon icon={CHIP_ICON[tone]} width={11} height={11} /> {statusLabel}
        </span>
      </div>
      <p className="text-[11px] font-light leading-relaxed text-[#BDEAFF]/60">{line}</p>
    </div>
  );
}

/** AI Readiness strip — FREE-tier teaser: 3 zero-cost checks on the
 * visitor's own domain (robots.txt AI-crawler rules, homepage JSON-LD,
 * llms.txt). */
function ReadinessStrip({ readiness }: { readiness: AiReadiness }) {
  const chips: { label: string; tone: ChipTone; statusLabel: string; line: string }[] = [];

  // Check 1 — robots.txt AI-crawler rules
  if (readiness.robotsTxt.status === 'blocked') {
    const n = readiness.robotsTxt.blockedBots.length;
    chips.push({
      label: 'robots.txt',
      tone: 'fail',
      statusLabel: 'Blocked',
      line: `Your site blocks ${n} AI crawler${n === 1 ? '' : 's'} (${readiness.robotsTxt.blockedBots.join(', ')}) — they can't cite what they can't read`,
    });
  } else if (readiness.robotsTxt.status === 'allowed') {
    chips.push({
      label: 'robots.txt',
      tone: 'pass',
      statusLabel: 'Allowed',
      line: 'AI crawlers can read your site',
    });
  } else if (readiness.robotsTxt.status === 'no_robots_txt') {
    chips.push({
      label: 'robots.txt',
      tone: 'pass',
      statusLabel: 'Allowed',
      line: 'No robots.txt — AI crawlers default to allowed',
    });
  } else if (readiness.robotsTxt.status === 'protected') {
    chips.push({
      label: 'robots.txt',
      tone: 'warn',
      statusLabel: 'Protected',
      line: 'Bot defense blocks automated readers — your security layer may block AI crawlers too. Worth verifying.',
    });
  } else {
    chips.push({
      label: 'robots.txt',
      tone: 'unknown',
      statusLabel: 'Unknown',
      line: "We couldn't check your robots.txt",
    });
  }

  // Check 2 — homepage structured data (JSON-LD)
  if (readiness.structuredData.status === 'local_schema') {
    // Backend note is "{Type} schema declares the business type" — recover Type.
    const declared = readiness.structuredData.note.split(' schema declares')[0];
    const type = declared !== readiness.structuredData.note
      ? declared
      : (readiness.structuredData.schemaTypes[0] ?? 'LocalBusiness');
    chips.push({
      label: 'Structured data',
      tone: 'pass',
      statusLabel: 'Found',
      line: `${type} schema found — AI systems can confirm what your business is`,
    });
  } else if (readiness.structuredData.status === 'other_schema') {
    chips.push({
      label: 'Structured data',
      tone: 'warn',
      statusLabel: 'Incomplete',
      line: "Structured data exists but doesn't declare your business type",
    });
  } else if (readiness.structuredData.status === 'no_schema') {
    chips.push({
      label: 'Structured data',
      tone: 'fail',
      statusLabel: 'Missing',
      line: 'No structured business data found on your homepage',
    });
  } else if (readiness.structuredData.status === 'protected') {
    chips.push({
      label: 'Structured data',
      tone: 'warn',
      statusLabel: 'Protected',
      line: "Bot defense blocked our read — couldn't check structured data. The same layer may block AI crawlers.",
    });
  } else {
    chips.push({
      label: 'Structured data',
      tone: 'unknown',
      statusLabel: 'Unknown',
      line: "We couldn't check your homepage structured data",
    });
  }

  // Check 3 — llms.txt (honest framing: emerging convention, NOT a factor)
  if (readiness.llmsTxt.status === 'present') {
    chips.push({
      label: 'llms.txt',
      tone: 'pass',
      statusLabel: 'Found',
      line: 'llms.txt found',
    });
  } else if (readiness.llmsTxt.status === 'missing') {
    chips.push({
      label: 'llms.txt',
      tone: 'unknown',
      statusLabel: 'Missing',
      line: 'No llms.txt yet — a simple file that introduces your business to AI assistants. Few businesses have one, which makes it an easy early win. We create one as part of every Initial Audit.',
    });
  } else {
    chips.push({
      label: 'llms.txt',
      tone: 'unknown',
      statusLabel: 'Unknown',
      line: "We couldn't check llms.txt — if it's missing, it's an easy early win. We create one as part of every Initial Audit.",
    });
  }

  return (
    <div className="rounded-[2px] border border-[#BDEAFF]/20 bg-[#0B1A21] p-6 sm:p-8">
      <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#83D6FA]">
        AI readiness — can AI systems read your site?
      </p>
      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        {chips.map((c) => (
          <ReadinessChip key={c.label} {...c} />
        ))}
      </div>
    </div>
  );
}

function ResultsView({
  free,
  unlocked,
  onUnlocked,
  onReset,
}: {
  free: FreeResults;
  unlocked: UnlockedResults | null;
  onUnlocked: (u: UnlockedResults) => void;
  onReset: () => void;
}) {
  const [email, setEmail] = useState('');
  const [unlockError, setUnlockError] = useState('');
  const unlock = trpc.snapshot.unlockSnapshot.useMutation({
    onSuccess: (data) => {
      setUnlockError('');
      onUnlocked({
        competitors: data.competitors,
        results: data.results,
        googleKeptCitations: data.googleKeptCitations,
        readiness: data.readiness,
      });
    },
    onError: (err) => setUnlockError(err.message || 'Something went wrong — please try again.'),
  });

  const citedCount = useMemo(
    () => free.results.filter((r) => r.aioPresent && r.cited).length,
    [free]
  );
  const aioCount = useMemo(() => free.results.filter((r) => r.aioPresent).length, [free]);

  const auditHref = `mailto:hello@aisearchiq.net?subject=${encodeURIComponent(
    `Initial Audit — ${free.domain}`
  )}`;

  return (
    <div className="mt-10 space-y-5">
      {/* Score card */}
      <div className="flex flex-col items-center gap-6 rounded-[2px] border border-[#BDEAFF]/20 bg-[#0B1A21] p-6 sm:flex-row sm:p-8">
        {free.score === null ? (
          <div className="flex h-36 w-36 shrink-0 items-center justify-center rounded-full border border-[#83D6FA]/30 bg-[#83D6FA]/5 p-4 text-center">
            <span className="text-[12px] font-medium leading-snug text-[#83D6FA]">
              No AI answers yet
            </span>
          </div>
        ) : (
          <ScoreDial score={free.score} />
        )}
        <div className="text-center sm:text-left">
          {free.score === null ? (
            <>
              <h2 className="text-[18px] font-semibold">No AI Overviews in your space yet</h2>
              <p className="mt-2 text-[13px] font-light leading-relaxed text-[#BDEAFF]/70">
                Google isn't showing AI answers for these buyer questions — yet. First movers win:
                the businesses that get cited early tend to keep the spot.
              </p>
            </>
          ) : (
            <>
              <h2 className="text-[18px] font-semibold">
                {free.domain} was cited in {citedCount} of {aioCount} AI answers
              </h2>
              <p className="mt-2 text-[13px] font-light leading-relaxed text-[#BDEAFF]/70">
                {free.score >= 60
                  ? "Strong — Google's AI already trusts you. Now defend the spot."
                  : free.score >= 30
                    ? 'You show up sometimes — but competitors are taking the rest of these answers.'
                    : "Google's AI is sending your buyers to competitors. That's fixable."}
              </p>
            </>
          )}
          {free.topCompetitor && (
            <p className="mt-3 inline-flex items-center gap-2 rounded-[2px] border border-red-400/30 bg-red-400/10 px-3 py-1.5 text-[12px] font-light text-red-200">
              <Icon icon={icons.target} width={14} height={14} />
              <span>
                <strong className="font-semibold">{free.topCompetitor}</strong> is being cited
                instead of you
              </span>
            </p>
          )}
        </div>
      </div>

      {/* AI Readiness strip — FREE-tier teaser (3 zero-cost checks) */}
      {(unlocked?.readiness ?? free.readiness) && (
        <ReadinessStrip readiness={(unlocked?.readiness ?? free.readiness)!} />
      )}

      {/* Per-query verdicts */}
      <div className="rounded-[2px] border border-[#BDEAFF]/20 bg-[#0B1A21] p-6 sm:p-8">
        <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#83D6FA]">
          The 5 questions we asked Google
        </p>
        <ul className="mt-4 space-y-2.5">
          {free.results.map((r) => (
            <li key={r.query} className="flex items-center justify-between gap-3 text-[12px]">
              <span className="font-light text-[#BDEAFF]/85">“{r.query}”</span>
              <VerdictChip result={r} />
            </li>
          ))}
        </ul>
      </div>

      {/* Competitor reveal / unlock gate */}
      {!unlocked ? (
        <div className="rounded-[2px] border border-[#BDEAFF]/20 bg-[#0B1A21] p-6 sm:p-8">
          <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#83D6FA]">
            Who Google cites instead of you
          </p>
          <ul className="mt-4 space-y-2">
            {free.topCompetitor && (
              <li className="flex items-center justify-between rounded-[2px] border border-[#BDEAFF]/15 bg-[#10242D] px-3 py-2.5 text-[13px]">
                <span className="font-medium text-white">{free.topCompetitor}</span>
                <span className="text-[10px] font-light uppercase tracking-[0.08em] text-emerald-300">
                  Revealed
                </span>
              </li>
            )}
            {[0, 1, 2].map((i) => (
              <li
                key={i}
                className="flex items-center justify-between rounded-[2px] border border-[#BDEAFF]/10 bg-[#10242D] px-3 py-2.5 text-[13px]"
              >
                <span className="select-none font-medium text-[#BDEAFF]/40 blur-sm">
                  competitor-{i + 2}.com
                </span>
                <span className="flex items-center gap-1 text-[10px] font-light uppercase tracking-[0.08em] text-[#BDEAFF]/40">
                  <Icon icon={icons.lock} width={11} height={11} /> Locked
                </span>
              </li>
            ))}
          </ul>

          <form
            className="mt-5"
            onSubmit={(e) => {
              e.preventDefault();
              setUnlockError('');
              unlock.mutate({ runId: free.runId, email: email.trim() });
            }}
          >
            <label htmlFor="snapshot-email" className="text-[13px] font-medium text-white">
              See every competitor Google cites instead of you — free
            </label>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row">
              <input
                id="snapshot-email"
                type="email"
                required
                autoComplete="email"
                placeholder="you@company.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="h-11 flex-1 rounded-[2px] border border-[#BDEAFF]/20 bg-[#10242D] px-3 text-sm text-white outline-none placeholder:text-[#BDEAFF]/30 focus:border-[#83D6FA]"
              />
              <button
                type="submit"
                disabled={unlock.isPending}
                className="flex h-11 items-center justify-center gap-2 rounded-[2px] bg-[#3289AE] px-5 text-sm font-medium text-white transition-colors hover:bg-[#256B8C] disabled:opacity-50"
              >
                {unlock.isPending ? (
                  <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                ) : (
                  <Icon icon={icons.eye} width={15} height={15} />
                )}
                Unlock full results
              </button>
            </div>
            {unlockError && (
              <p className="mt-2 flex items-center gap-1.5 text-[12px] font-light text-red-300">
                <Icon icon={icons.dangerTriangle} width={13} height={13} /> {unlockError}
              </p>
            )}
            <p className="mt-2 text-[11px] font-light text-[#BDEAFF]/40">
              We'll email the full breakdown — no spam, ever.
            </p>
          </form>
        </div>
      ) : (
        <>
          {/* Unlocked competitor table */}
          <div className="rounded-[2px] border border-[#83D6FA]/30 bg-[#0B1A21] p-6 sm:p-8">
            <p className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.14em] text-[#83D6FA]">
              <Icon icon={icons.checkCircle} width={13} height={13} />
              Unlocked — full results emailed to you
            </p>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-[12px]">
                <thead>
                  <tr className="border-b border-[#BDEAFF]/15">
                    <th className="px-2 py-2 font-medium text-[#BDEAFF]/60">Competitor</th>
                    <th className="px-2 py-2 text-right font-medium text-[#BDEAFF]/60">
                      Cited in answers
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {unlocked.competitors.map((c) => (
                    <tr key={c.domain} className="border-b border-[#BDEAFF]/10 last:border-0">
                      <td className="px-2 py-2.5 font-medium text-white">{c.domain}</td>
                      <td className="px-2 py-2.5 text-right font-light text-[#BDEAFF]/70">
                        {c.citedIn} of {unlocked.results.length}
                      </td>
                    </tr>
                  ))}
                  {unlocked.competitors.length === 0 && (
                    <tr>
                      <td colSpan={2} className="px-2 py-6 text-center font-light text-[#BDEAFF]/50">
                        {unlocked.googleKeptCitations
                          ? "Google kept every citation for itself — all references pointed to Maps/Business Profiles. In your market, AI visibility runs through your Google Business Profile first."
                          : "No competitor domains were cited in these answers."}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Audit CTA */}
          <div className="rounded-[2px] border border-[#83D6FA]/40 bg-gradient-to-br from-[#0B1A21] to-[#10242D] p-6 text-center sm:p-8">
            <h3 className="text-[18px] font-semibold">Want this fixed?</h3>
            <p className="mx-auto mt-2 max-w-md text-[13px] font-light leading-relaxed text-[#BDEAFF]/70">
              The Initial Audit maps every AI answer in your market, pinpoints why competitors get
              cited, and hands you the exact plan to take their spot.
            </p>
            <a
              href={auditHref}
              className="mt-5 inline-flex h-11 items-center gap-2 rounded-[2px] bg-[#3289AE] px-6 text-sm font-medium text-white transition-colors hover:bg-[#256B8C]"
            >
              Book your full Initial Audit ($399)
              <Icon icon={icons.arrowRight} width={15} height={15} />
            </a>
          </div>
        </>
      )}

      <div className="text-center">
        <button
          onClick={onReset}
          className="text-[12px] font-light text-[#83D6FA] underline underline-offset-2 transition-opacity hover:opacity-80"
        >
          Run another snapshot
        </button>
      </div>
    </div>
  );
}
