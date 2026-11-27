import { type CSSProperties, createContext, type ReactNode, useContext, useState } from 'react';
import { AppSidebar, MachineSwitcher } from '@/components/app-sidebar';
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar';
import { cn } from '@/lib/utils';

const PageHeaderSlotContext = createContext<HTMLElement | null>(null);

export function usePageHeaderSlot(): HTMLElement | null {
  return useContext(PageHeaderSlotContext);
}

/** The bar over every page and, with a `machineId`, the sidebar under it. `PageHeader` renders into the bar's slot. */
export function AppShell({ machineId, children }: { machineId?: string; children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const hasSidebar = machineId !== undefined;

  return (
    <SidebarProvider className="flex-col" style={{ '--sidebar-width': '16.25rem' } as CSSProperties}>
      <header className="sticky top-0 z-20 flex h-(--app-bar-height) shrink-0 items-center gap-2 border-b bg-background px-4 pt-[env(safe-area-inset-top)]">
        {hasSidebar ? <SidebarTrigger className="size-10 md:size-8" /> : null}
        {/* Below `md` a machine page has no room for the switcher beside its title, so it is in the sidebar sheet. */}
        <div className={cn('min-w-0 max-w-64 shrink', hasSidebar && 'hidden md:block')}>
          <MachineSwitcher machineId={machineId} />
        </div>
        <span className={cn('select-none px-1 text-muted-foreground', hasSidebar && 'hidden md:block')}>/</span>
        <div ref={setSlot} className="flex min-w-0 flex-1" />
      </header>
      <PageHeaderSlotContext value={slot}>
        <div className="flex min-w-0 flex-1">
          {hasSidebar ? <AppSidebar machineId={machineId} /> : null}
          <SidebarInset className="min-w-0">{children}</SidebarInset>
        </div>
      </PageHeaderSlotContext>
    </SidebarProvider>
  );
}
