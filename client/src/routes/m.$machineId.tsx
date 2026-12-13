import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link, Outlet } from '@tanstack/react-router';
import { LoaderCircleIcon, RefreshCwIcon } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { errorMessage, listMachines, qk } from '@/api';
import { AppShell } from '@/components/app-shell';
import { FilePanelProvider } from '@/components/file-panel';
import { GitPanelProvider } from '@/components/git-panel';
import { PageHeader } from '@/components/page-header';
import { Button, buttonVariants } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useSessionListEvents } from '@/hooks/use-change-stream';
import { cn } from '@/lib/utils';

export const Route = createFileRoute('/m/$machineId')({
  component: MachineLayout,
});

function MachineLayout() {
  const { machineId } = Route.useParams();
  const machines = useQuery({ queryKey: qk.machines, queryFn: listMachines });
  const machine = machines.data?.find((entry) => entry.id === machineId);
  useSessionListEvents(machine?.online ? machineId : null);
  // Once the machine was online on this page, a drop keeps the page mounted, so an open session resumes instead of replaying.
  const [shownId, setShownId] = useState<string | null>(null);
  const seenOnline = machine?.online || shownId === machineId ? machineId : null;
  if (seenOnline !== shownId) setShownId(seenOnline);

  let body: ReactNode;
  if (machine && (machine.online || shownId === machineId)) {
    // One shape online and offline: `Outlet` stays at the same position, so React never remounts it.
    body = (
      <>
        {machine.online ? null : (
          <div className="shrink-0 border-b bg-muted px-3 py-1.5 text-center text-muted-foreground text-xs">
            This machine went offline. Waiting for it to reconnect…
          </div>
        )}
        <Outlet />
      </>
    );
  } else if (machine) {
    body = (
      <>
        <PageHeader title={machine.name ?? machine.id} subtitle="Offline" />
        <Notice
          title="This machine is offline"
          text="arcRemote is not connected to it right now. This page continues by itself when the machine reconnects."
        >
          <Button
            variant="outline"
            className="h-10 md:h-8"
            disabled={machines.isFetching}
            onClick={() => machines.refetch()}
          >
            {machines.isFetching ? <LoaderCircleIcon className="animate-spin" /> : <RefreshCwIcon />}
            Retry
          </Button>
        </Notice>
      </>
    );
  } else if (machines.data) {
    body = (
      <>
        <PageHeader title="Machine not found" />
        <Notice
          title="Machine not found"
          text={`No machine with the id ${machineId} is registered. It may have been removed, or its key deleted.`}
        >
          <Link to="/" className={cn(buttonVariants({ variant: 'outline' }), 'h-10 md:h-8')}>
            All machines
          </Link>
        </Notice>
      </>
    );
  } else if (machines.isError) {
    body = (
      <>
        <PageHeader title="arcRemote" />
        <Notice title="Could not load machines" text={errorMessage(machines.error)}>
          <Button
            variant="outline"
            className="h-10 md:h-8"
            disabled={machines.isFetching}
            onClick={() => machines.refetch()}
          >
            {machines.isFetching ? <LoaderCircleIcon className="animate-spin" /> : <RefreshCwIcon />}
            Retry
          </Button>
        </Notice>
      </>
    );
  } else {
    body = (
      <>
        <PageHeader title={<Skeleton className="h-4 w-32" />} />
        <div className="flex flex-col gap-3 p-4" role="status" aria-label="Loading">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-2/3" />
        </div>
      </>
    );
  }

  return (
    <GitPanelProvider machineId={machineId}>
      <FilePanelProvider machineId={machineId}>
        <AppShell machineId={machineId}>{body}</AppShell>
      </FilePanelProvider>
    </GitPanelProvider>
  );
}

function Notice({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <h2 className="font-medium text-base">{title}</h2>
      <p className="max-w-sm break-words text-muted-foreground text-sm">{text}</p>
      {children}
    </div>
  );
}
