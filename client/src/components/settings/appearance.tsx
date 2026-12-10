import { MonitorIcon, MoonIcon, SunIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Frame, FrameHeader } from '@/components/ui/frame';
import { setTheme, type Theme, useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';

const THEME_OPTIONS = [
  { value: 'system', label: 'System', Icon: MonitorIcon },
  { value: 'light', label: 'Light', Icon: SunIcon },
  { value: 'dark', label: 'Dark', Icon: MoonIcon },
] satisfies { value: Theme; label: string; Icon: typeof MonitorIcon }[];

export function Appearance() {
  const theme = useTheme();

  return (
    <Frame>
      <FrameHeader className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="font-semibold text-lg tracking-tight">Appearance</h2>
          <p className="text-muted-foreground text-sm">System follows the light or dark setting of this device.</p>
        </div>
        <div className="flex w-fit gap-0.5 rounded-lg border p-0.5">
          {THEME_OPTIONS.map(({ value, label, Icon }) => (
            <Button
              key={value}
              variant="ghost"
              className={cn(
                'h-10 rounded-md text-muted-foreground md:h-7',
                theme === value && 'bg-muted text-foreground dark:hover:bg-muted',
              )}
              onClick={() => setTheme(value)}
            >
              <Icon />
              {label}
            </Button>
          ))}
        </div>
      </FrameHeader>
    </Frame>
  );
}
