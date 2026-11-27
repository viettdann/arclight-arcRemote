import type { ApiKeyInfo, CreateKeyResponse } from '@arcremote/shared/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckIcon, CopyIcon, LoaderCircleIcon, RefreshCwIcon, Trash2Icon } from 'lucide-react';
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
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';

const KEY_NAME_MAX = 60;

export function Keys() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  // The plain key exists only in this state: the server keeps a hash and never returns it again.
  const [created, setCreated] = useState<CreateKeyResponse | null>(null);
  const [deleting, setDeleting] = useState<ApiKeyInfo | null>(null);

  const keys = useQuery({ queryKey: qk.keys, queryFn: listKeys });

  const create = useMutation({
    mutationFn: (keyName: string) => createKey(keyName),
    onSuccess: (result) => {
      setCreated(result);
      setName('');
      return queryClient.invalidateQueries({ queryKey: qk.keys });
    },
  });

  const remove = useMutation({
    mutationFn: (key: ApiKeyInfo) => deleteKey(key.id),
    onSuccess: async (_result, key) => {
      if (created?.id === key.id) setCreated(null);
      setDeleting(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.keys }),
        queryClient.invalidateQueries({ queryKey: qk.machines }),
      ]);
    },
  });

  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 className="font-medium text-base">API keys</h2>
        <p className="text-muted-foreground text-sm">
          A machine connects with a key. Create one, then run the install command on the machine.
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
          className="h-10 md:h-8"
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

      {created ? <CreatedKey created={created} onDone={() => setCreated(null)} /> : null}

      {keys.isPending ? (
        <div className="flex flex-col gap-2" role="status" aria-label="Loading keys">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : keys.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="break-words text-destructive text-sm">
            {errorMessage(keys.error)}
          </p>
          <Button variant="outline" className="h-10 md:h-8" onClick={() => keys.refetch()}>
            <RefreshCwIcon />
            Try again
          </Button>
        </div>
      ) : keys.data.length === 0 ? (
        <p className="rounded-lg border p-3 text-muted-foreground text-sm">No keys yet.</p>
      ) : (
        <ul className="flex min-w-0 flex-col divide-y rounded-lg border">
          {keys.data.map((key) => (
            <li key={key.id} className="flex min-w-0 items-center gap-2 py-2 pr-1 pl-3">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate font-medium text-sm">{key.name}</span>
                <span className="truncate text-muted-foreground text-xs">
                  Created {formatDate(key.createdAt)} ·{' '}
                  {key.lastUsedAt === null ? 'never used' : `last used ${formatDate(key.lastUsedAt)}`}
                </span>
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="size-10 shrink-0"
                aria-label={`Delete key ${key.name}`}
                onClick={() => {
                  remove.reset();
                  setDeleting(key);
                }}
              >
                <Trash2Icon />
              </Button>
            </li>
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
    </section>
  );
}

function CreatedKey({ created, onDone }: { created: CreateKeyResponse; onDone: () => void }) {
  const command = `curl -fsSL ${window.location.origin}/install.sh | ARCREMOTE_SERVER_KEY=${created.key} bash`;
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg border p-3">
      <div className="flex flex-col gap-1">
        <h3 className="font-medium text-sm">Key “{created.name}” created</h3>
        <p className="text-muted-foreground text-sm">Copy it now. It is shown only this once.</p>
      </div>
      <CopyField label="Key" value={created.key} />
      <CopyField label="Install command (run it on the machine)" value={command} />
      <Button variant="outline" className="h-10 self-start md:h-8" onClick={onDone}>
        I have copied it
      </Button>
    </div>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.add({ type: 'error', title: 'Could not copy', description: 'Select the text and copy it by hand.' });
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-muted-foreground text-xs">{label}</span>
      <div className="flex min-w-0 items-start gap-1 rounded-md bg-muted p-1 pl-2.5">
        <code className="min-w-0 flex-1 select-all break-all py-2 font-mono text-xs">{value}</code>
        <Button
          variant="ghost"
          size="icon"
          className="size-10 shrink-0"
          aria-label={copied ? 'Copied' : `Copy ${label.toLowerCase()}`}
          onClick={copy}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      </div>
    </div>
  );
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' });
}
