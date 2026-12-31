import type { ClaudeUsageResponse } from '@arcremote/shared/api';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { getClaudeUsage, qk } from '@/api';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from '@/components/ui/sidebar';
import { cn } from '@/lib/utils';

// arcremote caches a read for 5 minutes, so polling faster only returns the same answer.
export const USAGE_POLL_MS = 60_000;
const LOW_LEFT_PERCENT = 10;

type UsageWindow = ClaudeUsageResponse['windows'][number];

/** Percent left in a window, or null once it has reset since it was read. */
export function usageLeft(window: UsageWindow, now: number): number | null {
  if (window.resetsAt !== null && window.resetsAt <= now) return null;
  return 100 - Math.max(0, Math.min(100, Math.round(window.usedPercent)));
}

/** The least left across windows, which is the one that stops a turn; reset windows don't count. */
export function bindingUsageLeft(windows: readonly UsageWindow[], now: number): number | null {
  const lefts = windows.map((w) => usageLeft(w, now)).filter((left) => left !== null);
  return lefts.length === 0 ? null : Math.min(...lefts);
}

export function formatResetsAt(at: number, now: number): string {
  const minutes = Math.max(1, Math.round((at - now) / 60_000));
  if (minutes < 60) return `in ${minutes}m`;
  if (minutes < 24 * 60) return `in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return new Date(at).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

/** A 16px ring filled clockwise to `percent`; `className` colors the filled arc. */
export function Ring({ percent, className }: { percent: number | null; className: string }) {
  const r = 6;
  const c = 2 * Math.PI * r;
  return (
    <svg className="size-4 shrink-0 fill-none stroke-2" viewBox="0 0 16 16">
      <circle className="stroke-border" cx="8" cy="8" r={r} />
      {percent === null || percent <= 0 ? null : (
        <circle
          className={className}
          cx="8"
          cy="8"
          r={r}
          strokeLinecap="round"
          strokeDasharray={`${(Math.min(100, percent) / 100) * c} ${c}`}
          transform="rotate(-90 8 8)"
        />
      )}
    </svg>
  );
}

/** The plan usage shared by the sidebar and the composer; undefined while loading and for an account without plan limits. */
export function useClaudeUsage(machineId: string, enabled: boolean): ClaudeUsageResponse | undefined {
  const usage = useQuery({
    queryKey: qk.usage(machineId),
    queryFn: () => getClaudeUsage(machineId),
    enabled,
    // An arcremote older than 1.2.0 answers 404; the usage then stays hidden.
    retry: false,
    staleTime: USAGE_POLL_MS,
    refetchInterval: enabled ? USAGE_POLL_MS : false,
  });
  const data = usage.data;
  if (data === undefined || (!data.available && data.error === null)) return undefined;
  return data;
}

/** Every plan window with what is left of it and when it resets. */
export function ClaudeUsageWindows({ data, now }: { data: ClaudeUsageResponse; now: number }) {
  return (
    <>
      {data.error !== null ? <p className="break-words text-muted-foreground">{data.error}</p> : null}
      {data.windows.map((window) => {
        const windowLeft = usageLeft(window, now);
        return (
          <div key={window.label} className="flex items-baseline justify-between gap-3">
            <span className="truncate text-muted-foreground">{window.label}</span>
            <span className="shrink-0 tabular-nums">
              {windowLeft === null ? (
                'Reset, refreshing'
              ) : (
                <>
                  <span className={cn('font-medium', windowLeft <= LOW_LEFT_PERCENT && 'text-destructive')}>
                    {windowLeft}%
                  </span>{' '}
                  left
                  {window.resetsAt !== null ? (
                    <span className="text-muted-foreground"> · {formatResetsAt(window.resetsAt, now)}</span>
                  ) : null}
                </>
              )}
            </span>
          </div>
        );
      })}
    </>
  );
}

/** A ring with what is left of the tightest Claude plan window; tapping it lists every window. */
export function ClaudeUsage({ machineId, online }: { machineId: string; online: boolean }) {
  const [open, setOpen] = useState(false);
  const { setOpenMobile } = useSidebar();
  const data = useClaudeUsage(machineId, online);
  if (data === undefined) return null;

  const now = Date.now();
  const left = bindingUsageLeft(data.windows, now);
  const summary = data.error !== null ? 'Unavailable' : left === null ? 'Refreshing' : `${left}% left`;

  return (
    <Collapsible open={open} onOpenChange={setOpen} render={<SidebarMenuItem />}>
      <CollapsibleTrigger render={<SidebarMenuButton className="h-10 md:h-8" />}>
        <Ring
          percent={left}
          className={left !== null && left <= LOW_LEFT_PERCENT ? 'stroke-destructive' : 'stroke-primary'}
        />
        <span className="min-w-0 flex-1 truncate">Claude usage</span>
        <span
          className={cn(
            'shrink-0 text-muted-foreground text-xs tabular-nums',
            left !== null && left <= LOW_LEFT_PERCENT && 'text-destructive',
          )}
        >
          {summary}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-1 px-2 pt-1 pb-2 text-xs">
          <ClaudeUsageWindows data={data} now={now} />
          <p className="text-muted-foreground">
            {data.plan !== null ? `${data.plan[0]?.toUpperCase()}${data.plan.slice(1)} plan · ` : ''}checked{' '}
            {new Date(data.checkedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
          </p>
          <Link
            to="/m/$machineId/usage"
            params={{ machineId }}
            className="self-start py-1 text-link underline-offset-2 hover:underline"
            onClick={() => setOpenMobile(false)}
          >
            Usage history
          </Link>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
