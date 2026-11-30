import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { RefreshCwIcon } from 'lucide-react';
import { type CSSProperties, type ReactNode, useEffect, useState } from 'react';
import { ApiError, errorMessage, getClaudeUsageHistory, qk } from '@/api';
import { USAGE_POLL_MS } from '@/components/claude-usage';
import { PageHeader } from '@/components/page-header';
import { Button } from '@/components/ui/button';
import { Frame, FrameHeader, FramePanel } from '@/components/ui/frame';
import { Skeleton } from '@/components/ui/skeleton';
import {
  claudeFiveHourReport,
  DAY_MS,
  HOUR_MS,
  type ClaudeUsageDay,
  claudeUsageDaily,
  type ClaudeFiveHourReport,
  type ClaudeUsageHeatmapDay,
  splitClaudeUsageWindows,
  type ClaudeUsageWindow,
  claudeUsageHeatmap,
  WEEK_MS,
  claudeUsageWeekly,
  SLOT_MS,
} from '@/lib/claude-usage-history';
import { cn } from '@/lib/utils';

// One neutral hue, light to dark, for 1-20% up to 81-100%.
const RAMP = ['bg-foreground/15', 'bg-foreground/30', 'bg-foreground/45', 'bg-foreground/65', 'bg-foreground/85'];

const HATCH: CSSProperties = {
  backgroundImage: 'repeating-linear-gradient(135deg, var(--color-border) 0 2px, transparent 2px 7px)',
};

export const Route = createFileRoute('/m/$machineId/usage')({
  component: UsagePage,
});

function UsagePage() {
  const { machineId } = Route.useParams();
  const history = useQuery({
    queryKey: qk.usageHistory(machineId),
    queryFn: () => getClaudeUsageHistory(machineId),
    refetchInterval: USAGE_POLL_MS,
    retry: false,
  });
  // An idle machine adds no rows, so a poll alone would not move the clock, the elapsed time or the reset check.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), USAGE_POLL_MS);
    return () => clearInterval(timer);
  }, []);

  let body: ReactNode;
  if (history.isPending) {
    body = (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-56 w-full" />
      </div>
    );
  } else if (history.isError) {
    body =
      history.error instanceof ApiError && history.error.status === 404 ? (
        <Empty text="This machine's arcremote does not keep usage history. Update it to 1.3.0 or later." />
      ) : (
        <div className="flex flex-col items-start gap-2">
          <p className="break-words text-destructive text-sm">{errorMessage(history.error)}</p>
          <Button variant="outline" className="h-10 md:h-8" onClick={() => history.refetch()}>
            <RefreshCwIcon />
            Try again
          </Button>
        </div>
      );
  } else if (history.data.samples.length === 0) {
    body = (
      <Empty text="No usage recorded yet. arcremote reads the plan usage every 5 to 10 minutes; accounts on an API key have none." />
    );
  } else {
    const fiveHour = splitClaudeUsageWindows(history.data.samples, 'fiveHour');
    const weekly = splitClaudeUsageWindows(history.data.samples, 'weekly');
    body = (
      <>
        <FiveHourSection report={claudeFiveHourReport(fiveHour, now)} now={now} />
        <HeatmapSection days={claudeUsageHeatmap(fiveHour, now)} now={now} />
        <div className="grid min-w-0 gap-6 lg:grid-cols-2">
          <DailySection days={claudeUsageDaily(fiveHour, weekly, now)} />
          <WeeklySection weeks={claudeUsageWeekly(weekly)} now={now} />
        </div>
      </>
    );
  }

  return (
    <>
      <PageHeader title="Claude usage" />
      <div className="mx-auto flex w-full min-w-0 max-w-7xl flex-col gap-6 p-4 md:p-6">{body}</div>
    </>
  );
}

function Empty({ text }: { text: string }) {
  return (
    <Frame>
      <FramePanel className="p-4 text-muted-foreground text-sm">{text}</FramePanel>
    </Frame>
  );
}

function Section({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <Frame>
      <FrameHeader className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="font-semibold text-base tracking-tight">{title}</h2>
        {meta ? <span className="text-muted-foreground text-sm">{meta}</span> : null}
      </FrameHeader>
      <FramePanel>{children}</FramePanel>
    </Frame>
  );
}

function FiveHourSection({ report, now }: { report: ClaudeFiveHourReport | null; now: number }) {
  if (report === null) {
    return (
      <Section title="5-hour window">
        <p className="p-4 text-muted-foreground text-sm">Nothing used in the current 5-hour window.</p>
      </Section>
    );
  }
  const { window, slots, baseline, projected, hitsLimitAt, resetsAt } = report;
  const first = window.points[0]?.at ?? window.start;
  const last = window.points.at(-1)?.at ?? first;
  const elapsed = Math.min(100, Math.max(0, Math.round(((now - window.start) / (resetsAt - window.start)) * 100)));
  const rest = Math.max(0, Math.round(projected - window.peak));

  return (
    <Section
      title="5-hour window"
      meta={
        <>
          {clock(first)} – {clock(last)} · resets {clock(resetsAt)}
          {hitsLimitAt !== null ? (
            <span className="text-destructive"> · hits the limit ~{clock(hitsLimitAt)}</span>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-5 p-4">
        <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
          <Stat label="Used" value={`${Math.round(window.peak)}%`} />
          <Stat label="Active for" value={duration(last - first)} />
          <Stat label="Reads" value={String(window.points.length)} />
          <Stat label="Projected" value={`${projected}%`} strong={projected >= 100} />
        </dl>

        <div className="flex flex-col gap-1">
          <div className="flex h-8 w-full gap-0.5 overflow-hidden rounded-md bg-muted">
            {baseline > 0 ? (
              <div
                title={`Before the first read: ${Math.round(baseline)}%`}
                className="flex shrink-0 items-center justify-center overflow-hidden bg-foreground/20 text-[10px] tabular-nums"
                style={{ width: `${baseline}%` }}
              >
                {baseline >= 6 ? `${Math.round(baseline)}%` : null}
              </div>
            ) : null}
            {slots.map((slot, index) => {
              const width = Math.max(0, slot.gain);
              if (width <= 0) return null;
              return (
                <div
                  key={slot.from}
                  title={`${clock(slot.from)} – ${clock(slot.to)}: +${Math.round(slot.gain)}%`}
                  className={cn(
                    'flex shrink-0 items-center justify-center overflow-hidden text-[10px] text-background tabular-nums',
                    index % 2 === 0 ? 'bg-foreground/60' : 'bg-foreground/75',
                  )}
                  style={{ width: `${width}%` }}
                >
                  {width >= 6 ? `+${Math.round(slot.gain)}%` : null}
                </div>
              );
            })}
            {rest > 0 ? (
              <div
                title={`Projected: +${rest}%`}
                className="flex shrink-0 items-center justify-center text-[10px] text-muted-foreground tabular-nums"
                style={{ width: `${rest}%`, ...HATCH }}
              >
                {rest >= 6 ? `+${rest}%` : null}
              </div>
            ) : null}
          </div>
          <div className="flex justify-between text-muted-foreground text-xs tabular-nums">
            <span>0%</span>
            <span>100%</span>
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full bg-foreground/30" style={{ width: `${elapsed}%` }} />
          </div>
          <div className="flex justify-between gap-2 text-muted-foreground text-xs tabular-nums">
            <span>{clock(window.start)}</span>
            <span className="text-foreground">
              Now {clock(now)} ({elapsed}% elapsed)
            </span>
            <span>
              {clock(resetsAt)} ({duration(resetsAt - now)} left)
            </span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[32rem] text-sm tabular-nums">
            <thead className="text-left text-muted-foreground text-xs">
              <tr className="[&>th]:pb-2 [&>th]:font-normal">
                <th>Time</th>
                <th>Added</th>
                <th>Total</th>
                <th>Reads</th>
                <th>Burn rate</th>
              </tr>
            </thead>
            <tbody className="divide-y [&_td]:py-1.5">
              {slots.map((slot) => (
                <tr key={slot.from}>
                  <td>
                    {clock(slot.from)} – {clock(slot.to)}
                  </td>
                  <td className="font-medium">+{Math.round(slot.gain)}%</td>
                  <td>{Math.round(slot.percent)}%</td>
                  <td>{slot.samples}</td>
                  <td>{Math.round(slot.gain * (HOUR_MS / SLOT_MS))}%/h</td>
                </tr>
              ))}
              {rest > 0 ? (
                <tr className="text-muted-foreground" style={HATCH}>
                  <td>Projected</td>
                  <td className={cn(projected >= 100 && 'text-destructive')}>+{rest}%</td>
                  <td className={cn(projected >= 100 && 'text-destructive')}>{projected}%</td>
                  <td>–</td>
                  <td>–</td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </Section>
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex gap-1.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn('font-medium tabular-nums', strong && 'text-destructive')}>{value}</dd>
    </div>
  );
}

function HeatmapSection({ days, now }: { days: ClaudeUsageHeatmapDay[]; now: number }) {
  const today = days.at(-1)?.dayStart;
  const hourNow = new Date(now).getHours();
  return (
    <Section title="Last 7 days" meta="Highest 5-hour usage in each hour">
      <div className="flex flex-col gap-3 overflow-x-auto p-4">
        <div className="grid min-w-[40rem] grid-cols-[3rem_repeat(24,minmax(0,1fr))] gap-0.5 text-[10px] text-muted-foreground tabular-nums">
          <span />
          {Array.from({ length: 24 }, (_, hour) => (
            <span key={hour} className={cn('text-center', hour === hourNow && 'font-medium text-foreground')}>
              {String(hour).padStart(2, '0')}
            </span>
          ))}
          {days.map((day) => (
            <HeatmapRow key={day.dayStart} day={day} isToday={day.dayStart === today} hourNow={hourNow} />
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-muted-foreground text-xs">
          <span className="flex items-center gap-1.5">
            <span className="size-3 rounded-sm border border-dashed" />
            Not used
          </span>
          <span className="flex items-center gap-1">
            1%
            {RAMP.map((step) => (
              <span key={step} className={cn('h-3 w-6 rounded-sm', step)} />
            ))}
            100%
          </span>
        </div>
      </div>
    </Section>
  );
}

function HeatmapRow({ day, isToday, hourNow }: { day: ClaudeUsageHeatmapDay; isToday: boolean; hourNow: number }) {
  const name = new Date(day.dayStart).toLocaleDateString(undefined, { weekday: 'short' });
  return (
    <>
      <span className={cn('self-center', isToday && 'font-medium text-foreground')}>{name}</span>
      {day.hours.map((value, hour) => (
        <span
          key={hour}
          title={`${name} ${String(hour).padStart(2, '0')}:00 · ${value === null ? 'not used' : `${Math.round(value)}%`}`}
          className={cn(
            'aspect-square rounded-sm',
            value === null ? 'border border-dashed' : RAMP[percentStep(value)],
            isToday && hour === hourNow && 'ring-1 ring-foreground',
          )}
        />
      ))}
    </>
  );
}

function DailySection({ days }: { days: ClaudeUsageDay[] }) {
  const today = days[0]?.dayStart;
  return (
    <Section title="Daily">
      <table className="w-full text-sm tabular-nums">
        <thead className="text-left text-muted-foreground text-xs">
          <tr className="[&>th]:px-4 [&>th]:pt-3 [&>th]:pb-2 [&>th]:font-normal">
            <th>Day</th>
            <th>5-hour peak</th>
            <th>Windows</th>
            <th>Weekly used</th>
          </tr>
        </thead>
        <tbody className="divide-y [&_td]:px-4 [&_td]:py-2">
          {days.map((day) => (
            <tr key={day.dayStart} className={cn(day.peak === null && 'text-muted-foreground')}>
              <td>
                {day.dayStart === today
                  ? 'Today'
                  : new Date(day.dayStart).toLocaleDateString(undefined, {
                      weekday: 'short',
                      month: 'short',
                      day: 'numeric',
                    })}
              </td>
              <td className="font-medium">{day.peak === null ? '–' : `${Math.round(day.peak)}%`}</td>
              <td>{day.windows}</td>
              <td>{day.weeklyGain > 0 ? `+${Math.round(day.weeklyGain)}%` : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

function WeeklySection({ weeks, now }: { weeks: ClaudeUsageWindow[]; now: number }) {
  return (
    <Section title="Weekly">
      {weeks.length === 0 ? (
        <p className="p-4 text-muted-foreground text-sm">No weekly usage recorded.</p>
      ) : (
        <ul className="flex flex-col divide-y text-sm">
          {weeks.map((week) => {
            const end = week.resetsAt ?? week.start + WEEK_MS;
            const current = end > now;
            const left = Math.max(0, 100 - week.peak);
            const daysLeft = Math.max(1, Math.ceil((end - now) / DAY_MS));
            return (
              <li key={week.points[0]?.at ?? week.start} className="flex flex-col gap-0.5 px-4 py-2.5">
                <div className="flex items-baseline justify-between gap-3">
                  <span>
                    {day(week.start)} – {day(end)}
                    {current ? <span className="text-muted-foreground"> · current</span> : null}
                  </span>
                  <span className="font-medium tabular-nums">{Math.round(week.peak)}%</span>
                </div>
                <div className="flex justify-between gap-3 text-muted-foreground text-xs tabular-nums">
                  <span>
                    {Math.round(left)}% left
                    {current ? ` · up to ${Math.round(left / daysLeft)}%/day to last until the reset` : ''}
                  </span>
                  <span>{current ? `resets in ${duration(end - now)}` : `reset ${day(end)}`}</span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

function percentStep(percent: number): number {
  return Math.min(RAMP.length - 1, Math.max(0, Math.ceil(percent / 20) - 1));
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function day(at: number): string {
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function duration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}
