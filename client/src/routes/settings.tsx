import { createFileRoute } from '@tanstack/react-router';
import { AppShell } from '@/components/app-shell';
import { PageHeader } from '@/components/page-header';
import { Appearance } from '@/components/settings/appearance';
import { Keys } from '@/components/settings/keys';

export const Route = createFileRoute('/settings')({
  component: SettingsPage,
});

function SettingsPage() {
  return (
    <AppShell>
      <PageHeader title="Settings" />
      <div className="mx-auto flex w-full min-w-0 max-w-7xl flex-col gap-10 p-4 pb-10 md:p-6">
        <Appearance />
        <Keys />
      </div>
    </AppShell>
  );
}
