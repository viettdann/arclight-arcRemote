import type * as React from 'react';
import { SidebarTrigger } from '@/components/ui/sidebar';

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <header className="sticky top-0 z-10 flex min-h-14 shrink-0 items-center gap-1 border-b bg-background px-2 pt-[env(safe-area-inset-top)]">
      <SidebarTrigger className="size-10 md:size-8" />
      {/* Positioned so an inline editor rendered by an action (session rename) can cover the title and nothing else. */}
      <div className="relative flex min-w-0 flex-1 items-center gap-2 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-sm">{title}</div>
          {subtitle ? <div className="truncate text-muted-foreground text-xs">{subtitle}</div> : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      </div>
    </header>
  );
}
