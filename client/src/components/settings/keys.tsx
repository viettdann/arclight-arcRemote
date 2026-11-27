import type { ApiKeyInfo } from '@arcremote/shared/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRightIcon, LoaderCircleIcon, RefreshCwIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { createKey, deleteKey, errorMessage, listKeys, qk } from '@/api';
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
import { KEY_NAME_MAX } from '@/components/connect-machine';
import { CopyButton, CopyField, installCommand } from '@/components/copy-field';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Frame, FrameHeader, FramePanel } from '@/components/ui/frame';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';

export function Keys() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  // The key just created opens with its install command, which is the next thing to do with it.
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ApiKeyInfo | null>(null);

  const keys = useQuery({ queryKey: qk.keys, queryFn: listKeys });

  const create = useMutation({
    mutationFn: (keyName: string) => createKey(keyName),
    onSuccess: async (result) => {
      // Before the refetch: the row reads it once, when it mounts.
      setCreatedId(result.id);
      setName('');
      await queryClient.invalidateQueries({ queryKey: qk.keys });
    },
  });

  const remove = useMutation({
    mutationFn: (key: ApiKeyInfo) => deleteKey(key.id),
    onSuccess: async () => {
      setDeleting(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.keys }),
        queryClient.invalidateQueries({ queryKey: qk.machines }),
      ]);
    },
  });

  return (
    <Frame>
      <FrameHeader className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="font-semibold text-lg tracking-tight">API keys</h1>
          <p className="text-muted-foreground text-sm">
            A machine connects with a key. Create one, then run its install command on the machine.
          </p>
        </div>

        <form
          className="flex min-w-0 flex-col gap-2 sm:flex-row"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() !== '' && !create.isPending) create.mutate(name.trim());
          }}
        >
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Key name, for example “laptop”"
            aria-label="Key name"
            maxLength={KEY_NAME_MAX}
            className="h-10 bg-background md:h-8"
            disabled={create.isPending}
          />
          <Button type="submit" className="h-10 md:h-8" disabled={name.trim() === '' || create.isPending}>
            {create.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
            {create.isPending ? 'Creating…' : 'Create key'}
          </Button>
        </form>
        {create.isError ? (
          <p role="alert" className="break-words text-destructive text-sm">
            {errorMessage(create.error)}
          </p>
        ) : null}
      </FrameHeader>

      {keys.isPending ? (
        <FramePanel className="flex flex-col gap-2 p-3" role="status" aria-label="Loading keys">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </FramePanel>
      ) : keys.isError ? (
        <FramePanel className="flex flex-col items-start gap-2 p-3">
          <p role="alert" className="break-words text-destructive text-sm">
            {errorMessage(keys.error)}
          </p>
          <Button variant="outline" className="h-10 md:h-8" onClick={() => keys.refetch()}>
            <RefreshCwIcon />
            Try again
          </Button>
        </FramePanel>
      ) : keys.data.length === 0 ? (
        <FramePanel className="p-4 text-muted-foreground text-sm">No keys yet.</FramePanel>
      ) : (
        <FramePanel>
          <ul className="flex min-w-0 flex-col divide-y">
            {keys.data.map((key) => (
              <KeyRow
                key={key.id}
                apiKey={key}
                defaultOpen={key.id === createdId}
                onDelete={() => {
                  remove.reset();
                  setDeleting(key);
                }}
              />
            ))}
          </ul>
        </FramePanel>
      )}

      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleting(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this key?</AlertDialogTitle>
            <AlertDialogDescription className="min-w-0 break-words">
              “{deleting?.name ?? 'This key'}” stops working at once. Every machine connected with it is disconnected
              and removed from arcRemote. Folders and sessions stay on those machines, and each one needs a new key to
              connect again.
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
              {remove.isPending ? 'Deleting…' : 'Delete key'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Frame>
  );
}

function KeyRow({ apiKey, defaultOpen, onDelete }: { apiKey: ApiKeyInfo; defaultOpen: boolean; onDelete: () => void }) {
  return (
    <li className="flex min-w-0 flex-col gap-2 px-4 py-3">
      <div className="flex min-w-0 items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate font-medium text-sm">{apiKey.name}</span>
          <span className="truncate text-muted-foreground text-xs">
            Created {formatDate(apiKey.createdAt)} ·{' '}
            {apiKey.lastUsedAt === null ? 'never used' : `last used ${formatDate(apiKey.lastUsedAt)}`}
          </span>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-10 shrink-0 text-muted-foreground md:size-8"
          aria-label={`Delete key ${apiKey.name}`}
          title="Delete key"
          onClick={onDelete}
        >
          <Trash2Icon />
        </Button>
      </div>

      {apiKey.key === null ? (
        <p className="text-muted-foreground text-sm">
          This key was created before arcRemote kept keys, so its value can't be shown. Machines using it stay
          connected; create a new key to connect another one.
        </p>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-1">
            <code className="wrap-anywhere min-w-0 flex-1 select-all font-mono text-xs">{apiKey.key}</code>
            <CopyButton value={apiKey.key} what="key" />
          </div>
          <Collapsible defaultOpen={defaultOpen} className="flex min-w-0 flex-col gap-2">
            <CollapsibleTrigger className="group flex min-h-10 w-fit items-center gap-1 rounded-md text-muted-foreground text-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:min-h-6">
              <ChevronRightIcon className="size-4 transition-transform group-data-panel-open:rotate-90" />
              Install command
            </CollapsibleTrigger>
            <CollapsibleContent>
              <CopyField value={installCommand(apiKey.key)} what="install command" />
            </CollapsibleContent>
          </Collapsible>
        </>
      )}
    </li>
  );
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' });
}
