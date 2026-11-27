import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link, Outlet } from '@tanstack/react-router';
import { LoaderCircleIcon, RefreshCwIcon } from 'lucide-react';
import { type ReactNode, useEffect } from 'react';
import { errorMessage, LAST_MACHINE_KEY, listMachines, qk } from '@/api';
import { AppSidebar } from '@/components/app-sidebar';
import { PageHeader } from '@/components/page-header';
import { Button, buttonVariants } from '@/components/ui/button';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

// Short enough that a machine coming back replaces the offline notice without a reload.
const MACHINES_POLL_MS = 4000;

export const Route = createFileRoute('/m/$machineId')({
  component: MachineLayout,
});

function MachineLayout() {
  const { machineId } = Route.useParams();
  const machines = useQuery({ queryKey: qk.machines, queryFn: listMachines, refetchInterval: MACHINES_POLL_MS });
  const machine = machines.data?.find((entry) => entry.id === machineId);
  const known = machine !== undefined;
  const missing = machines.data !== undefined && !known;

  // `/` redirects to this key, so it only ever names a machine the server still lists.
  useEffect(() => {
    try {
      if (known) localStorage.setItem(LAST_MACHINE_KEY, machineId);
      else if (missing && localStorage.getItem(LAST_MACHINE_KEY) === machineId) {
        localStorage.removeItem(LAST_MACHINE_KEY);
      }
    } catch {
      // Storage can be unavailable (private mode); the redirect then falls back to Settings.
    }
  }, [known, missing, machineId]);

  let body: ReactNode;
  if (machine?.online) {
    body = <Outlet />;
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
          <Link to="/settings" className={cn(buttonVariants({ variant: 'outline' }), 'h-10 md:h-8')}>
            Open Settings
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
    <SidebarProvider>
      <AppSidebar machineId={machineId} />
      <SidebarInset className="min-w-0">{body}</SidebarInset>
    </SidebarProvider>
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
