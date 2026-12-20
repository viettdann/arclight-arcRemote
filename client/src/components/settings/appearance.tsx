import { MonitorIcon, MoonIcon, SunIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Frame, FrameHeader } from '@/components/ui/frame';
import { type Palette, setPalette, setTheme, type Theme, usePalette, useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';

const THEME_OPTIONS = [
  { value: 'system', label: 'System', Icon: MonitorIcon },
  { value: 'light', label: 'Light', Icon: SunIcon },
  { value: 'dark', label: 'Dark', Icon: MoonIcon },
] satisfies { value: Theme; label: string; Icon: typeof MonitorIcon }[];

// Swatches are fixed hexes: palette tokens only resolve for the active palette.
const PALETTE_OPTIONS = [
  { value: 'github', label: 'GitHub', swatch: '#0969da' },
  { value: 'neutral', label: 'Neutral', swatch: '#737373' },
] satisfies { value: Palette; label: string; swatch: string }[];

const segmentClass = 'h-10 rounded-md text-muted-foreground md:h-7';
const segmentActiveClass = 'bg-muted text-foreground dark:hover:bg-muted';

export function Appearance() {
  const theme = useTheme();
  const palette = usePalette();

  return (
    <Frame>
      <FrameHeader className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 className="font-semibold text-lg tracking-tight">Appearance</h2>
          <p className="text-muted-foreground text-sm">System follows the light or dark setting of this device.</p>
        </div>
        <div className="flex flex-col gap-2">
          <span className="font-medium text-sm">Theme</span>
          <div className="flex w-fit gap-0.5 rounded-lg border p-0.5">
            {THEME_OPTIONS.map(({ value, label, Icon }) => (
              <Button
                key={value}
                variant="ghost"
                className={cn(segmentClass, theme === value && segmentActiveClass)}
                onClick={() => setTheme(value)}
              >
                <Icon />
                {label}
              </Button>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <span className="font-medium text-sm">Colors</span>
          <div className="flex w-fit gap-0.5 rounded-lg border p-0.5">
            {PALETTE_OPTIONS.map(({ value, label, swatch }) => (
              <Button
                key={value}
                variant="ghost"
                className={cn(segmentClass, palette === value && segmentActiveClass)}
                onClick={() => setPalette(value)}
              >
                <span className="size-3 rounded-full" style={{ backgroundColor: swatch }} />
                {label}
              </Button>
            ))}
          </div>
        </div>
      </FrameHeader>
    </Frame>
  );
}
