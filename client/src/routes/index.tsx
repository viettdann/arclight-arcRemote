import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { PlusIcon, RefreshCwIcon, SettingsIcon } from 'lucide-react';
import { useState } from 'react';
import { errorMessage, listMachines, qk } from '@/api';
import { ConnectMachine } from '@/components/connect-machine';
import { MachineList } from '@/components/machine-list';
import { Button, buttonVariants } from '@/components/ui/button';
import { Frame, FrameHeader } from '@/components/ui/frame';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

const MACHINES_POLL_MS = 5000;

export const Route = createFileRoute('/')({
  component: HomePage,
});

function HomePage() {
  const machines = useQuery({ queryKey: qk.machines, queryFn: listMachines, refetchInterval: MACHINES_POLL_MS });
  const [adding, setAdding] = useState(false);
  const list = machines.data;
  const online = list?.filter((machine) => machine.online).length ?? 0;

  return (
    <div className="flex min-h-svh flex-col">
      <header className="sticky top-0 z-10 flex h-(--app-bar-height) shrink-0 items-center gap-2 border-b bg-background px-4 pt-[env(safe-area-inset-top)]">
        <span className="font-semibold text-sm">arcRemote</span>
        <Link
          to="/settings"
          className={cn(buttonVariants({ variant: 'ghost' }), 'ml-auto h-10 text-muted-foreground md:h-8')}
        >
          <SettingsIcon />
          Settings
        </Link>
      </header>

      <main className="mx-auto flex w-full min-w-0 max-w-7xl flex-col gap-4 p-4 md:p-6">
        {list === undefined && machines.isError ? (
          <div className="flex flex-col items-start gap-2">
            <h1 className="font-semibold text-lg">Could not load machines</h1>
            <p className="wrap-break-word text-destructive text-sm">{errorMessage(machines.error)}</p>
            <Button
              variant="outline"
              className="h-10 md:h-8"
              disabled={machines.isFetching}
              onClick={() => machines.refetch()}
            >
              <RefreshCwIcon className={cn(machines.isFetching && 'animate-spin')} />
              Try again
            </Button>
          </div>
        ) : list === undefined ? (
          <div className="flex flex-col gap-4">
            <Skeleton className="h-7 w-40" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : list.length === 0 ? (
          <div className="flex max-w-xl flex-col gap-8">
            <div className="flex flex-col gap-2">
              <h1 className="text-balance font-semibold text-2xl tracking-tight">Connect your first machine</h1>
              <p className="text-pretty text-muted-foreground text-sm">
                arcRemote runs Claude Code on your own computers and lets you work with it from this browser. Nothing is
                connected yet, so start with one machine.
              </p>
            </div>
            <ConnectMachine />
          </div>
        ) : (
          <Frame>
            <FrameHeader className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <div className="flex flex-col gap-0.5">
                <h1 className="font-semibold text-lg tracking-tight">Machines</h1>
                <p className="text-muted-foreground text-sm tabular-nums">
                  {online} of {list.length} online
                </p>
              </div>
              <Button className="h-10 md:h-8" onClick={() => setAdding(true)}>
                <PlusIcon />
                Add machine
              </Button>
            </FrameHeader>
            <MachineList />
          </Frame>
        )}
      </main>

      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Add a machine</DialogTitle>
            <DialogDescription>Any computer you can open a terminal on.</DialogDescription>
          </DialogHeader>
          <ConnectMachine />
        </DialogContent>
      </Dialog>
    </div>
  );
}
