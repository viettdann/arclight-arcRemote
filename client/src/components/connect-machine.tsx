import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowRightIcon, CheckIcon, ChevronsUpDownIcon, LoaderCircleIcon, PlusIcon, RefreshCwIcon } from 'lucide-react';
import { type ReactNode, useId, useRef, useState } from 'react';
import { createKey, errorMessage, listKeys, listMachines, qk } from '@/api';
import { CopyField, installCommand } from '@/components/copy-field';
import { OnlineDot } from '@/components/online-dot';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

export const KEY_NAME_MAX = 60;

// Fast enough that the machine shows up while the person is still looking at the terminal they pasted into.
const CONNECT_POLL_MS = 2000;

/** The three steps that put a machine on the list: a key, the install command carrying it, and the machine arriving. */
export function ConnectMachine() {
  const queryClient = useQueryClient();
  const keys = useQuery({ queryKey: qk.keys, queryFn: listKeys });
  const machines = useQuery({ queryKey: qk.machines, queryFn: listMachines, refetchInterval: CONNECT_POLL_MS });
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const nameId = useId();

  // Machines already listed when the steps opened are not the one being connected.
  const knownIds = useRef<Set<string> | null>(null);
  if (knownIds.current === null && machines.data) knownIds.current = new Set(machines.data.map((entry) => entry.id));
  const arrived = (machines.data ?? []).filter((entry) => knownIds.current !== null && !knownIds.current.has(entry.id));

  // A key from before keys were stored has no value to put in the command.
  const usable = (keys.data ?? []).flatMap((entry) => (entry.key === null ? [] : [{ ...entry, key: entry.key }]));
  const key = usable.find((entry) => entry.id === pickedId) ?? usable[0];
  const showForm = naming || key === undefined;

  const create = useMutation({
    mutationFn: (keyName: string) => createKey(keyName),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: qk.keys });
      setPickedId(result.id);
      setNaming(false);
      setName('');
    },
  });

  if (keys.isPending) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-5 w-1/2" />
      </div>
    );
  }
  if (keys.isError) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p className="wrap-break-word text-destructive text-sm">{errorMessage(keys.error)}</p>
        <Button variant="outline" className="h-10 md:h-8" onClick={() => keys.refetch()}>
          <RefreshCwIcon />
          Try again
        </Button>
      </div>
    );
  }

  return (
    <ol className="flex min-w-0 flex-col">
      <Step
        number={1}
        state={showForm ? 'current' : 'done'}
        title={showForm ? <label htmlFor={nameId}>Name a key for the machine</label> : 'Key the machine signs in with'}
      >
        {showForm ? (
          <>
            <form
              className="flex w-full min-w-0 flex-col gap-2 sm:flex-row"
              onSubmit={(event) => {
                event.preventDefault();
                if (name.trim() !== '' && !create.isPending) create.mutate(name.trim());
              }}
            >
              <Input
                id={nameId}
                name="name"
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Key name, for example “laptop”"
                maxLength={KEY_NAME_MAX}
                autoComplete="off"
                className="h-10 sm:max-w-xs md:h-8"
                disabled={create.isPending}
              />
              <Button type="submit" className="h-10 md:h-8" disabled={name.trim() === '' || create.isPending}>
                {create.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
                {create.isPending ? 'Creating…' : 'Create key'}
              </Button>
              {key !== undefined ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="h-10 md:h-8"
                  disabled={create.isPending}
                  onClick={() => setNaming(false)}
                >
                  Cancel
                </Button>
              ) : null}
            </form>
            {create.isError ? (
              <p className="wrap-break-word text-destructive text-sm">{errorMessage(create.error)}</p>
            ) : null}
          </>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="outline" className="h-10 max-w-full justify-between gap-2 md:h-8" />}
            >
              <span className="truncate">{key.name}</span>
              <ChevronsUpDownIcon className="text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-56">
              {usable.map((entry) => (
                <DropdownMenuItem key={entry.id} className="min-h-10 md:min-h-8" onClick={() => setPickedId(entry.id)}>
                  <span className={cn('min-w-0 flex-1 truncate', entry.id === key.id && 'font-medium')}>
                    {entry.name}
                  </span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem className="min-h-10 md:min-h-8" onClick={() => setNaming(true)}>
                <PlusIcon />
                New key
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </Step>

      <Step
        number={2}
        state={key === undefined ? 'waiting' : arrived.length > 0 ? 'done' : 'current'}
        title="Run this in a terminal on the machine"
      >
        {key === undefined ? (
          <code className="wrap-anywhere w-full rounded-lg border border-dashed px-3 py-2.5 font-mono text-muted-foreground text-xs leading-relaxed">
            {installCommand('<key>')}
          </code>
        ) : (
          <>
            <CopyField value={installCommand(key.key)} what="install command" label="Copy" className="w-full" />
            <p className="text-muted-foreground text-sm">
              It installs arcremote as a service and connects it to this server.
            </p>
          </>
        )}
      </Step>

      <Step number={3} last state={arrived.length > 0 ? 'done' : 'waiting'} title="The machine shows up here">
        {arrived.length > 0 ? (
          <ul className="flex w-full min-w-0 flex-col gap-2">
            {arrived.map((machine) => (
              <li key={machine.id} className="flex min-w-0 items-center gap-2">
                <OnlineDot online={machine.online} />
                <span className="min-w-0 flex-1 truncate font-medium text-sm">{machine.name ?? machine.id}</span>
                <Link
                  to="/m/$machineId"
                  params={{ machineId: machine.id }}
                  className={cn(buttonVariants(), 'h-10 md:h-8')}
                >
                  Open
                  <ArrowRightIcon />
                </Link>
              </li>
            ))}
          </ul>
        ) : key === undefined ? (
          <p className="text-muted-foreground text-sm">No refresh needed: it is listed as soon as it connects.</p>
        ) : (
          <p className="flex items-center gap-2 text-muted-foreground text-sm">
            <LoaderCircleIcon className="size-4 shrink-0 animate-spin" />
            Waiting for the machine to connect…
          </p>
        )}
      </Step>
    </ol>
  );
}

type StepState = 'done' | 'current' | 'waiting';

function Step({
  number,
  title,
  state,
  last = false,
  children,
}: {
  number: number;
  title: ReactNode;
  /** `waiting` is a step that cannot be acted on yet. */
  state: StepState;
  last?: boolean;
  children: ReactNode;
}) {
  return (
    <li className="flex min-w-0 gap-3">
      <div className="flex shrink-0 flex-col items-center gap-1.5">
        <span
          className={cn(
            'flex size-6 items-center justify-center rounded-full border font-medium text-xs tabular-nums',
            state === 'current' && 'border-primary bg-primary text-primary-foreground',
            state === 'waiting' && 'text-muted-foreground',
          )}
        >
          {state === 'done' ? <CheckIcon className="size-3.5" /> : number}
        </span>
        {last ? null : <span className="w-px flex-1 bg-border" />}
      </div>
      <div className={cn('flex min-w-0 flex-1 flex-col items-start gap-2 pt-0.5 *:max-w-full', !last && 'pb-7')}>
        <h2 className={cn('font-medium text-sm', state === 'waiting' && 'text-muted-foreground')}>{title}</h2>
        {children}
      </div>
    </li>
  );
}
