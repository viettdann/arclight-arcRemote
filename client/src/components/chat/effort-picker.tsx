import { Slider } from '@base-ui/react/slider';
import type { EffortLevel } from '@arcremote/shared/api';
import { useState } from 'react';
import { Button } from '@/components/ui/button';

export const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

/** What the trigger and the menu header call the running level: the chosen one, else the model's default when known. */
export function effortSummary(effort: EffortLevel | null, knownDefault: EffortLevel | undefined): string {
  if (effort !== null) return EFFORT_LABELS[effort];
  return knownDefault === undefined ? 'Default' : `Default · ${EFFORT_LABELS[knownDefault]}`;
}

interface EffortPickerProps {
  /** The levels the model offers, in EFFORT_LEVELS order. */
  levels: readonly EffortLevel[];
  effort: EffortLevel | null;
  knownDefault: EffortLevel | undefined;
  onPick: (effort: EffortLevel | null) => void;
}

// Max is a mode outside the scale, so it gets its own button beside Default rather than a slider stop.
export function EffortPicker({ levels, effort, knownDefault, onPick }: EffortPickerProps) {
  const steps: EffortLevel[] = levels.filter((level) => level !== 'max');
  const offersMax = levels.includes('max');
  const shown = effort ?? knownDefault;
  const at = shown === undefined ? -1 : steps.indexOf(shown);
  // Off the scale (Max, or a default not known yet), the thumb rests at the top stop, dimmed.
  const index = at === -1 ? steps.length - 1 : at;
  const [dragging, setDragging] = useState<number | null>(null);
  const onScale = effort !== null && steps.includes(effort);

  return (
    <div className="flex flex-col gap-1.5 px-2 pt-1 pb-1.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-muted-foreground">Effort</span>
        <span className="font-medium">{effortSummary(effort, knownDefault)}</span>
      </div>
      {steps.length > 1 ? (
        <Slider.Root
          min={0}
          max={steps.length - 1}
          step={1}
          thumbAlignment="edge"
          value={dragging ?? index}
          onValueChange={(value) => setDragging(value)}
          onValueCommitted={(value) => {
            setDragging(null);
            const next = steps[value];
            if (next !== undefined && next !== effort) onPick(next);
          }}
          className={onScale || dragging !== null ? '' : 'opacity-50'}
        >
          <Slider.Control className="flex h-6 touch-none items-center pointer-coarse:h-9">
            <Slider.Track className="h-1.5 w-full rounded-full bg-muted">
              <Slider.Indicator className="rounded-full bg-primary" />
              <Slider.Thumb className="size-4 rounded-full border border-border bg-background shadow-sm pointer-coarse:size-6" />
            </Slider.Track>
          </Slider.Control>
          <div className="flex justify-between text-[11px] text-muted-foreground">
            {steps.map((step) => (
              <span key={step} className={step === shown ? 'text-foreground' : ''}>
                {EFFORT_LABELS[step]}
              </span>
            ))}
          </div>
        </Slider.Root>
      ) : null}
      <div className="flex gap-1">
        <Button
          size="sm"
          variant={effort === null ? 'secondary' : 'ghost'}
          className="flex-1"
          onClick={() => {
            if (effort !== null) onPick(null);
          }}
        >
          Default
        </Button>
        {steps.length === 1 ? (
          <Button
            size="sm"
            variant={effort === steps[0] ? 'secondary' : 'ghost'}
            className="flex-1"
            onClick={() => {
              if (steps[0] !== undefined && effort !== steps[0]) onPick(steps[0]);
            }}
          >
            {steps[0] === undefined ? null : EFFORT_LABELS[steps[0]]}
          </Button>
        ) : null}
        {offersMax ? (
          <Button
            size="sm"
            variant={effort === 'max' ? 'secondary' : 'ghost'}
            className="flex-1"
            onClick={() => {
              if (effort !== 'max') onPick('max');
            }}
          >
            Max
          </Button>
        ) : null}
      </div>
      {knownDefault === undefined && effort === null ? (
        <p className="text-[11px] text-muted-foreground">
          Claude Code reports its default level after the first reply.
        </p>
      ) : null}
    </div>
  );
}
