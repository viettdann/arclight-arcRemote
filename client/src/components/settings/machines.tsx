import type { MachineInfo } from '@arcremote/shared/api';
import { MACHINE_NAME_MAX } from '@arcremote/shared/tunnel';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { DownloadIcon, LoaderCircleIcon, PencilIcon, RefreshCwIcon, Trash2Icon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  ApiError,
  deleteMachine,
  errorMessage,
  LAST_MACHINE_KEY,
  listMachines,
  qk,
  renameMachine,
  updateMachine,
} from '@/api';
import { OnlineDot } from '@/components/app-sidebar';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';

const POLL_MS = 5000;
const POLL_UPDATING_MS = 2000;
// A binary that fails to start is rolled back only after about two minutes of retries, so wait past that.
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;

/** What the machine looked like when Update was pressed; the update is over once it reconnects, on any version. */
interface PendingUpdate {
  fromVersion: string | null;
  fromConnectedAt: number | null;
  startedAt: number;
}

export function Machines() {
  const queryClient = useQueryClient();
  const [updates, setUpdates] = useState<Record<string, PendingUpdate>>({});
  const [updateErrors, setUpdateErrors] = useState<Record<string, string>>({});
  const [deleting, setDeleting] = useState<MachineInfo | null>(null);
  const updating = Object.keys(updates).length > 0;

  const machines = useQuery({
    queryKey: qk.machines,
    queryFn: listMachines,
    refetchInterval: updating ? POLL_UPDATING_MS : POLL_MS,
  });

  const endUpdate = (id: string, error: string | null) => {
    setUpdates(({ [id]: _ended, ...rest }) => rest);
    setUpdateErrors(({ [id]: _previous, ...rest }) => (error === null ? rest : { ...rest, [id]: error }));
  };

  const startUpdate = async (machine: MachineInfo) => {
    setUpdateErrors(({ [machine.id]: _previous, ...rest }) => rest);
    setUpdates((current) => ({
      ...current,
      [machine.id]: { fromVersion: machine.version, fromConnectedAt: machine.connectedAt, startedAt: Date.now() },
    }));
    try {
      const result = await updateMachine(machine.id);
      if ('code' in result) endUpdate(machine.id, result.message);
    } catch (error) {
      // The machine exits to restart on the new binary, which can cut this very response short; the poll decides then.
      if (error instanceof ApiError && error.code === 'machine_unavailable') return;
      endUpdate(machine.id, errorMessage(error));
    }
  };

  // Each poll result is checked against the pending updates: a new connection ends one, with or without a new version.
  const list = machines.data;
  // Identical poll results keep the same `data` object, so the fetch time is what makes the timeout check run again.
  const polledAt = machines.dataUpdatedAt;
  const endUpdateRef = useRef(endUpdate);
  endUpdateRef.current = endUpdate;
  useEffect(() => {
    if (polledAt === 0) return;
    for (const [id, pending] of Object.entries(updates)) {
      const machine = list?.find((entry) => entry.id === id);
      if (list && !machine) {
        endUpdateRef.current(id, null);
      } else if (machine?.online && machine.version !== pending.fromVersion) {
        endUpdateRef.current(id, null);
        toast.add({
          type: 'success',
          title: `${machine.name ?? machine.id} updated`,
          description: machine.version ? `Now on version ${machine.version}.` : undefined,
        });
      } else if (machine?.online && machine.connectedAt !== pending.fromConnectedAt) {
        endUpdateRef.current(
          id,
          `The machine restarted on the same version (${machine.version ?? 'unknown'}). The new version did not start and was rolled back.`,
        );
      } else if (Date.now() - pending.startedAt > UPDATE_TIMEOUT_MS) {
        endUpdateRef.current(
          id,
          'The machine did not reconnect after the update. Check its service with install.sh status.',
        );
      }
    }
  }, [list, updates, polledAt]);

  const remove = useMutation({
    mutationFn: (machine: MachineInfo) => deleteMachine(machine.id),
    onSuccess: async (_result, machine) => {
      try {
        if (localStorage.getItem(LAST_MACHINE_KEY) === machine.id) localStorage.removeItem(LAST_MACHINE_KEY);
      } catch {
        // Without storage there is no remembered machine to forget.
      }
      setDeleting(null);
      await queryClient.invalidateQueries({ queryKey: qk.machines });
    },
  });

  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 className="font-medium text-base">Machines</h2>
        <p className="text-muted-foreground text-sm">Computers running arcremote that you can open folders on.</p>
      </div>

      {machines.isPending ? (
        <div className="flex flex-col gap-2" role="status" aria-label="Loading machines">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : machines.isError && !machines.data ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="break-words text-destructive text-sm">
            {errorMessage(machines.error)}
          </p>
          <Button variant="outline" className="h-10 md:h-8" onClick={() => machines.refetch()}>
            <RefreshCwIcon />
            Try again
          </Button>
        </div>
      ) : (machines.data ?? []).length === 0 ? (
        <p className="rounded-lg border p-3 text-muted-foreground text-sm">
          No machines yet. Create a key below and run its install command on the machine you want to use.
        </p>
      ) : (
        <ul className="flex min-w-0 flex-col divide-y rounded-lg border">
          {(machines.data ?? []).map((machine) => (
            <MachineRow
              key={machine.id}
              machine={machine}
              updating={machine.id in updates}
              updateError={updateErrors[machine.id] ?? null}
              onUpdate={() => startUpdate(machine)}
              onDelete={() => {
                remove.reset();
                setDeleting(machine);
              }}
            />
          ))}
        </ul>
      )}

      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleting(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this machine?</AlertDialogTitle>
            <AlertDialogDescription className="min-w-0 break-words">
              “{deleting ? (deleting.name ?? deleting.id) : 'This machine'}” is disconnected and removed from arcRemote,
              along with its name here. Its folders, sessions and the installed service stay on the machine, and it
              shows up again if it reconnects with a valid key.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {remove.isError ? (
            <p role="alert" className="min-w-0 break-words text-destructive text-sm">
              {errorMessage(remove.error)}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel className="h-10 md:h-8" disabled={remove.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              className="h-10 md:h-8"
              disabled={remove.isPending}
              onClick={() => deleting && remove.mutate(deleting)}
            >
              {remove.isPending ? 'Removing…' : 'Remove machine'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function MachineRow({
  machine,
  updating,
  updateError,
  onUpdate,
  onDelete,
}: {
  machine: MachineInfo;
  updating: boolean;
  updateError: string | null;
  onUpdate: () => void;
  onDelete: () => void;
}) {
  const queryClient = useQueryClient();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState('');
  // Enter and Escape unmount the input, which can still deliver a blur; only the first exit counts.
  const renameSettled = useRef(true);
  const shownName = machine.name ?? machine.id;

  const rename = useMutation({
    mutationFn: (name: string) => renameMachine(machine.id, name),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.machines }),
  });

  const startRename = () => {
    rename.reset();
    setDraft(machine.name ?? '');
    renameSettled.current = false;
    setRenaming(true);
  };
  const endRename = (commit: boolean) => {
    if (renameSettled.current) return;
    renameSettled.current = true;
    setRenaming(false);
    const next = draft.trim();
    if (commit && next !== '' && next !== machine.name) rename.mutate(next);
  };

  return (
    <li className="flex min-w-0 flex-col gap-2 p-3">
      <div className="flex min-w-0 items-center gap-2">
        <OnlineDot online={machine.online} />
        {renaming ? (
          <Input
            autoFocus
            value={draft}
            maxLength={MACHINE_NAME_MAX}
            aria-label="Machine name"
            placeholder={machine.id}
            className="h-10 md:h-8"
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => endRename(true)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                endRename(true);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                endRename(false);
              }
            }}
          />
        ) : (
          <>
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-medium text-sm">{rename.isPending ? rename.variables : shownName}</span>
              <span className="truncate font-mono text-muted-foreground text-xs">{machine.id}</span>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="size-10 shrink-0"
              aria-label={`Rename ${shownName}`}
              disabled={rename.isPending}
              onClick={startRename}
            >
              <PencilIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-10 shrink-0"
              aria-label={`Remove ${shownName}`}
              onClick={onDelete}
            >
              <Trash2Icon />
            </Button>
          </>
        )}
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 pl-4">
        <span className="min-w-0 break-words text-muted-foreground text-xs">
          {machine.online
            ? 'Online'
            : `Offline${machine.lastSeenAt ? `, last seen ${formatWhen(machine.lastSeenAt)}` : ''}`}
          {machine.version ? ` · version ${machine.version}` : ''}
          {machine.target ? ` · ${machine.target}` : ''}
        </span>
        <span className="flex flex-wrap items-center gap-2">
          {machine.online && !updating ? (
            <Link
              to="/m/$machineId"
              params={{ machineId: machine.id }}
              className={cn(buttonVariants({ variant: 'outline' }), 'h-10 md:h-8')}
            >
              Open
            </Link>
          ) : null}
          {updating ? (
            <Button variant="outline" className="h-10 md:h-8" disabled>
              <LoaderCircleIcon className="animate-spin" />
              Updating…
            </Button>
          ) : machine.updateAvailable ? (
            <Button variant="outline" className="h-10 md:h-8" onClick={onUpdate}>
              <DownloadIcon />
              Update
            </Button>
          ) : null}
        </span>
      </div>

      {rename.isError ? (
        <p role="alert" className="break-words pl-4 text-destructive text-sm">
          Could not rename: {errorMessage(rename.error)}
        </p>
      ) : null}
      {updateError !== null ? (
        <p role="alert" className="break-words pl-4 text-destructive text-sm">
          Update failed: {updateError}
        </p>
      ) : null}
    </li>
  );
}

function formatWhen(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
