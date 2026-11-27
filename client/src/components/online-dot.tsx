import { cn } from '@/lib/utils';

export function OnlineDot({ online }: { online: boolean }) {
  return (
    <span
      role="img"
      aria-label={online ? 'Online' : 'Offline'}
      className={cn('size-2 shrink-0 rounded-full', online ? 'bg-success' : 'bg-muted-foreground/40')}
    />
  );
}
