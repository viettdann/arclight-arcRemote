import { createFileRoute, useCanGoBack, useRouter } from '@tanstack/react-router';
import { XIcon } from 'lucide-react';
import { AppShell } from '@/components/app-shell';
import { PageHeader } from '@/components/page-header';
import { Appearance } from '@/components/settings/appearance';
import { Keys } from '@/components/settings/keys';
import { Button } from '@/components/ui/button';

export const Route = createFileRoute('/settings')({
  component: SettingsPage,
});

function SettingsPage() {
  const router = useRouter();
  const canGoBack = useCanGoBack();

  // A deep link or a reload has no in-app history entry to return to, so it closes to the machine list.
  const close = () => {
    if (canGoBack) router.history.back();
    else void router.navigate({ to: '/' });
  };

  return (
    <AppShell>
      <PageHeader
        title="Settings"
        actions={
          <Button variant="ghost" size="icon" className="size-10 md:size-8" title="Close settings" onClick={close}>
            <XIcon />
          </Button>
        }
      />
      <div className="mx-auto flex w-full min-w-0 max-w-7xl flex-col gap-10 p-4 pb-10 md:p-6">
        <Appearance />
        <Keys />
      </div>
    </AppShell>
  );
}
