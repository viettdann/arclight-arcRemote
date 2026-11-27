import type { ContextUsageResponse, SessionRunState } from '@arcremote/shared/api';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { getContextUsage, qk } from '@/api';
import { ClaudeUsageWindows, Ring, useClaudeUsage } from '@/components/claude-usage';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card';
import { cn } from '@/lib/utils';
import { formatTokens } from './blocks';

type Tone = 'ok' | 'near' | 'full';

const TONE_STROKE: Record<Tone, string> = {
  ok: 'stroke-success',
  near: 'stroke-warning',
  full: 'stroke-destructive',
};
const TONE_TEXT: Record<Tone, string> = { ok: '', near: 'text-warning', full: 'text-destructive' };
// Shares of the point compaction starts at.
const NEAR_SHARE = 0.6;
const FULL_SHARE = 0.85;
// Darkest first, so the largest category reads strongest in either theme.
const SEGMENT_FILLS = [
  'bg-foreground',
  'bg-foreground/70',
  'bg-foreground/50',
  'bg-foreground/35',
  'bg-foreground/25',
  'bg-foreground/15',
];
// `free` is the unused window, `buffer` the compaction reserve and `deferred` tool schemas kept out of the prompt.
const NOT_IN_PROMPT = new Set(['free', 'buffer', 'deferred']);

export interface ContextGauge {
  /** The window the CLI enforces, which an auto-compact window setting lowers below the model's. */
  limit: number;
  percent: number;
  /** Where auto-compact starts; null when it is off or the CLI does not say. */
  compactAt: number | null;
  tone: Tone;
  categories: { name: string; tokens: number; share: number }[];
}

export function contextGauge(usage: ContextUsageResponse): ContextGauge {
  const limit = usage.maxTokens;
  const used = usage.totalTokens;
  const percent = limit > 0 ? (used / limit) * 100 : 0;
  const compactAt = usage.isAutoCompactEnabled ? (usage.autoCompactThreshold ?? null) : null;
  const stopsAt = compactAt ?? limit;
  const share = stopsAt > 0 ? used / stopsAt : 1;
  const tone: Tone = share >= FULL_SHARE ? 'full' : share >= NEAR_SHARE ? 'near' : 'ok';

  const inPrompt = usage.categories.filter(
    (category) => category.tokens > 0 && !NOT_IN_PROMPT.has(category.kind ?? ''),
  );
  const promptTokens = inPrompt.reduce((sum, category) => sum + category.tokens, 0);
  const categories = inPrompt
    .map((category) => ({
      name: category.name,
      tokens: category.tokens,
      share: (category.tokens / promptTokens) * 100,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  return {
    limit,
    percent,
    compactAt,
    tone,
    categories,
  };
}

function formatPercent(value: number): string {
  return `${value < 10 ? value.toFixed(1) : Math.round(value)}%`;
}

function ContextDetails({ usage, machineId, open }: { usage: ContextUsageResponse; machineId: string; open: boolean }) {
  const gauge = contextGauge(usage);
  const plan = useClaudeUsage(machineId, open);
  const caption = [`${formatTokens(Math.max(0, gauge.limit - usage.totalTokens))} left`];
  if (gauge.compactAt !== null) caption.push(`compacts at ${formatTokens(gauge.compactAt)}`);
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="font-medium">Context window</span>
          <span className="shrink-0 text-xs tabular-nums">
            {formatTokens(usage.totalTokens)} / {formatTokens(gauge.limit)}{' '}
            <span className={cn('font-medium', TONE_TEXT[gauge.tone])}>({formatPercent(gauge.percent)})</span>
          </span>
        </div>
        <div className="relative flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-muted">
          {gauge.categories.map((category, index) => (
            <span
              key={category.name}
              className={cn('h-full shrink-0', SEGMENT_FILLS[Math.min(index, SEGMENT_FILLS.length - 1)])}
              style={{ width: `${(category.tokens / gauge.limit) * 100}%` }}
            />
          ))}
          {gauge.compactAt !== null && gauge.compactAt < gauge.limit ? (
            <span
              className="absolute inset-y-0 w-0.5 bg-destructive/70"
              style={{ left: `${(gauge.compactAt / gauge.limit) * 100}%` }}
            />
          ) : null}
        </div>
        <p className="text-muted-foreground text-xs">{caption.join(' · ')}</p>
      </div>
      {gauge.categories.length > 0 ? (
        <ul className="flex flex-col gap-1 text-xs">
          {gauge.categories.map((category, index) => (
            <li key={category.name} className="flex min-w-0 items-center gap-2">
              <span
                className={cn('size-2 shrink-0 rounded-full', SEGMENT_FILLS[Math.min(index, SEGMENT_FILLS.length - 1)])}
              />
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{category.name}</span>
              <span className="shrink-0 tabular-nums">{formatTokens(category.tokens)}</span>
              <span className="w-10 shrink-0 text-right text-muted-foreground tabular-nums">
                {formatPercent(category.share)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {plan !== undefined ? (
        <div className="flex flex-col gap-1 border-t pt-2 text-xs">
          <span className="font-medium text-sm">Plan usage</span>
          <ClaudeUsageWindows data={plan} now={Date.now()} />
        </div>
      ) : null}
    </>
  );
}

/** A ring with how full the session's context is; tapping it refreshes and lists what fills it and the plan's usage. */
export function ContextMeter({
  machineId,
  projectId,
  sessionId,
  runState,
}: {
  machineId: string;
  projectId: string;
  sessionId: string;
  runState: SessionRunState | null;
}) {
  const [open, setOpen] = useState(false);
  const usage = useQuery({
    queryKey: qk.context(machineId, projectId, sessionId),
    queryFn: () => getContextUsage(machineId, projectId, sessionId),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    // The cached figure may predate turns that ran while this session was not on screen.
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const { refetch } = usage;
  const previous = useRef(runState);
  // Usage changes when a turn ends, which is the moment the run state falls back to idle.
  useEffect(() => {
    const before = previous.current;
    previous.current = runState;
    if (runState === 'idle' && before !== null && before !== 'idle') void refetch();
  }, [runState, refetch]);
  useEffect(() => {
    if (open) void refetch();
  }, [open, refetch]);

  // No figure means the session was never live while on screen; a failed refresh keeps the last one.
  if (!usage.data) return null;
  const gauge = contextGauge(usage.data);
  return (
    <HoverCard open={open} onOpenChange={setOpen}>
      <HoverCardTrigger
        // A preview card opens on hover only, so a tap opens it too; the default trigger is a link.
        render={<button type="button" />}
        onClick={() => setOpen(true)}
        aria-label={`Context used: ${Math.round(gauge.percent)}%`}
        className="mr-1 flex size-6 shrink-0 items-center justify-center rounded-md outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Ring percent={gauge.percent} className={TONE_STROKE[gauge.tone]} />
      </HoverCardTrigger>
      <HoverCardContent side="top" align="end" className="flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-3">
        <ContextDetails usage={usage.data} machineId={machineId} open={open} />
      </HoverCardContent>
    </HoverCard>
  );
}
