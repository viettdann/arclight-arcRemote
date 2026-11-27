import type * as React from 'react';
import { createPortal } from 'react-dom';
import { usePageHeaderSlot } from '@/components/app-shell';

/** Fills the title and actions of the bar that `AppShell` renders; it renders nothing outside one. */
export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  const slot = usePageHeaderSlot();
  if (!slot) return null;

  return createPortal(
    // Positioned so an inline editor rendered by an action (session rename) can cover the title and nothing else.
    <div className="relative flex min-w-0 flex-1 items-center gap-2">
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium text-sm">{title}</div>
        {subtitle ? <div className="truncate text-muted-foreground text-xs">{subtitle}</div> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
    </div>,
    slot,
  );
}
