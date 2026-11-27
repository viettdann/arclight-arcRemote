import { createFileRoute } from '@tanstack/react-router';
import { AppSidebar } from '@/components/app-sidebar';
import { PageHeader } from '@/components/page-header';
import { Keys } from '@/components/settings/keys';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';

export const Route = createFileRoute('/settings')({
  component: SettingsPage,
});

function SettingsPage() {
  return (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset className="min-w-0">
        <PageHeader title="Settings" />
        <div className="mx-auto flex w-full min-w-0 max-w-2xl flex-col gap-10 p-4 pb-10">
          <Keys />
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}
