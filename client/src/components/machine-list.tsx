import type { MachineInfo } from '@arcremote/shared/api';
import { MACHINE_NAME_MAX } from '@arcremote/shared/tunnel';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowRightIcon, FolderIcon, PencilIcon, Trash2Icon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  ApiError,
  deleteMachine,
  errorMessage,
  listMachines,
  listProjects,
  qk,
  renameMachine,
  updateMachine,
} from '@/api';
import { OnlineDot } from '@/components/online-dot';
import { FramePanel } from '@/components/ui/frame';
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
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';

// Polled only while an update runs: the update-timeout check below runs on each fetch.
const POLL_UPDATING_MS = 2000;
// A row names the folders worked in last; the rest are one click away on the machine's own page.
const FOLDER_LINKS = 4;
// A binary that fails to start is rolled back only after about two minutes of retries, so wait past that.
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;

/** What the machine looked like when Update was pressed; the update is over once it reconnects, on any version. */
interface PendingUpdate {
  fromVersion: string | null;
  toVersion: string;
  fromConnectedAt: number | null;
  startedAt: number;
}

/** The registered machines as rows; the caller handles loading, failure and the empty list. */
export function MachineList() {
  const queryClient = useQueryClient();
  const [updates, setUpdates] = useState<Record<string, PendingUpdate>>({});
  const [updateErrors, setUpdateErrors] = useState<Record<string, string>>({});
  const [deleting, setDeleting] = useState<MachineInfo | null>(null);
  // `turnsRunning` is set when the machine refused a first try because sessions were mid-turn; confirming then forces it.
  const [confirmingUpdate, setConfirmingUpdate] = useState<{
    machine: MachineInfo;
    toVersion: string;
    turnsRunning?: string;
  } | null>(null);
  const updating = Object.keys(updates).length > 0;

  const machines = useQuery({
    queryKey: qk.machines,
    queryFn: listMachines,
    refetchInterval: updating ? POLL_UPDATING_MS : false,
  });

  const endUpdate = (id: string, error: string | null) => {
    setUpdates(({ [id]: _ended, ...rest }) => rest);
    setUpdateErrors(({ [id]: _previous, ...rest }) => (error === null ? rest : { ...rest, [id]: error }));
  };

  const startUpdate = async (machine: MachineInfo, toVersion: string, force: boolean) => {
    setUpdateErrors(({ [machine.id]: _previous, ...rest }) => rest);
    setUpdates((current) => ({
      ...current,
      [machine.id]: {
        fromVersion: machine.version,
        toVersion,
        fromConnectedAt: machine.connectedAt,
        startedAt: Date.now(),
      },
    }));
    try {
      const result = await updateMachine(machine.id, force);
      if ('code' in result && result.code === 'turns_running') {
        endUpdate(machine.id, null);
        setConfirmingUpdate({ machine, toVersion, turnsRunning: result.message });
      } else if ('code' in result) {
        endUpdate(machine.id, result.message);
      }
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
    onSuccess: async () => {
      setDeleting(null);
      await queryClient.invalidateQueries({ queryKey: qk.machines });
    },
  });

  return (
    <>
      <FramePanel>
        <ul className="flex min-w-0 flex-col divide-y">
          {(machines.data ?? []).map((machine) => (
            <MachineRow
              key={machine.id}
              machine={machine}
              updatingTo={updates[machine.id]?.toVersion ?? null}
              updateError={updateErrors[machine.id] ?? null}
              onUpdate={(toVersion) => setConfirmingUpdate({ machine, toVersion })}
              onDelete={() => {
                remove.reset();
                setDeleting(machine);
              }}
            />
          ))}
        </ul>
      </FramePanel>

      <AlertDialog
        open={confirmingUpdate !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmingUpdate(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="min-w-0 break-words">
              Update {confirmingUpdate ? (confirmingUpdate.machine.name ?? confirmingUpdate.machine.id) : 'machine'} to{' '}
              {confirmingUpdate?.toVersion}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmingUpdate?.turnsRunning ??
                'arcremote restarts on the new version, which stops any running session on this machine.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-10 md:h-8">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="h-10 md:h-8"
              onClick={() => {
                if (confirmingUpdate) {
                  const { machine, toVersion, turnsRunning } = confirmingUpdate;
                  void startUpdate(machine, toVersion, turnsRunning !== undefined);
                }
                setConfirmingUpdate(null);
              }}
            >
              {confirmingUpdate?.turnsRunning ? 'Update anyway' : 'Update'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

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
    </>
  );
}

function MachineRow({
  machine,
  updatingTo,
  updateError,
  onUpdate,
  onDelete,
}: {
  machine: MachineInfo;
  updatingTo: string | null;
  updateError: string | null;
  onUpdate: (toVersion: string) => void;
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

  const updating = updatingTo !== null;
  const { updateVersion } = machine;
  const canOpen = machine.online && !updating;
  const status = [
    machine.online ? 'Online' : `Offline${machine.lastSeenAt ? `, last seen ${formatWhen(machine.lastSeenAt)}` : ''}`,
    machine.version ? `version ${machine.version}` : null,
    machine.target,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <li className="flex min-w-0 flex-col gap-2 px-4 py-3">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-3">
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
                // Enter during IME composition confirms a candidate, not the rename.
                if (event.nativeEvent.isComposing) return;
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
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-baseline gap-2">
                {canOpen ? (
                  <Link
                    to="/m/$machineId"
                    params={{ machineId: machine.id }}
                    className="-my-1 truncate rounded-sm py-1 font-medium text-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {rename.isPending ? rename.variables : shownName}
                  </Link>
                ) : (
                  <span className="truncate font-medium text-sm">
                    {rename.isPending ? rename.variables : shownName}
                  </span>
                )}
                {machine.name === null ? null : (
                  <span className="hidden shrink-0 font-mono text-muted-foreground text-xs sm:inline">
                    {machine.id}
                  </span>
                )}
              </span>
              <span className="wrap-break-word text-muted-foreground text-xs">
                {status}
                {updating ? (
                  <> · Updating to {updatingTo}…</>
                ) : updateVersion !== null ? (
                  <>
                    {' · '}
                    <button
                      type="button"
                      className="-my-1 rounded-sm py-1 text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => onUpdate(updateVersion)}
                    >
                      {updateVersion} available · Update
                    </button>
                  </>
                ) : null}
              </span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1 max-sm:w-full max-sm:pl-5">
          {canOpen ? (
            <Link
              to="/m/$machineId"
              params={{ machineId: machine.id }}
              className={cn(buttonVariants({ variant: 'outline' }), 'h-10 md:h-8')}
            >
              Open
              <ArrowRightIcon />
            </Link>
          ) : null}
          <Button
            variant="ghost"
            size="icon"
            className="size-10 text-muted-foreground md:size-8"
            aria-label={`Rename ${shownName}`}
            title="Rename"
            disabled={rename.isPending || renaming}
            onClick={startRename}
          >
            <PencilIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-10 text-muted-foreground md:size-8"
            aria-label={`Remove ${shownName}`}
            title="Remove"
            onClick={onDelete}
          >
            <Trash2Icon />
          </Button>
        </div>
      </div>

      {canOpen ? <MachineFolders machineId={machine.id} /> : null}

      {rename.isError ? (
        <p role="alert" className="break-words pl-5 text-destructive text-sm">
          Could not rename: {errorMessage(rename.error)}
        </p>
      ) : null}
      {updateError !== null ? (
        <p role="alert" className="break-words pl-5 text-destructive text-sm">
          Update failed: {updateError}
        </p>
      ) : null}
    </li>
  );
}

/** Shortcuts into the folders last opened on a machine; silent while loading or when the machine has none. */
function MachineFolders({ machineId }: { machineId: string }) {
  const projects = useQuery({ queryKey: qk.projects(machineId), queryFn: () => listProjects(machineId) });
  const all = projects.data ?? [];
  if (all.length === 0) return null;
  const recent = [...all].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt).slice(0, FOLDER_LINKS);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 pl-5">
      {recent.map((project) => (
        <Link
          key={project.id}
          to="/m/$machineId/p/$projectId/new"
          params={{ machineId, projectId: project.id }}
          title={project.path}
          className="flex h-10 min-w-0 max-w-full items-center gap-1.5 rounded-md bg-muted px-2 text-xs outline-none hover:bg-[color-mix(in_oklch,var(--muted),var(--foreground)_6%)] focus-visible:ring-2 focus-visible:ring-ring md:h-7"
        >
          <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{project.name}</span>
        </Link>
      ))}
      {all.length > recent.length ? (
        <Link
          to="/m/$machineId"
          params={{ machineId }}
          className="flex h-10 items-center rounded-md px-2 text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:h-7"
        >
          {all.length - recent.length} more
        </Link>
      ) : null}
    </div>
  );
}

function formatWhen(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
