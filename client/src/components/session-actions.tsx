import type { SessionSummary } from '@arcremote/shared/api';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CopyIcon,
  EllipsisVerticalIcon,
  GitForkIcon,
  PencilIcon,
  Trash2Icon,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { deleteSession, errorMessage, forkSession, patchSession, qk } from '@/api';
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';

const ITEM_CLASS = 'min-h-10 md:min-h-8';

// Closing the menu moves focus around for a moment; a blur this soon after the editor opens is that, not the user leaving.
const RENAME_SETTLE_MS = 300;

export function SessionActions({
  machineId,
  projectId,
  session,
  onDeleted,
  onForked,
  triggerClassName,
}: {
  machineId: string;
  projectId: string;
  session: SessionSummary;
  onDeleted?: () => void;
  onForked?: (sessionId: string) => void;
  triggerClassName?: string;
}) {
  const queryClient = useQueryClient();
  const sessionId = session.sessionId;
  const title = session.customTitle ?? session.summary;
  const shownTitle = title.trim() === '' ? 'Untitled session' : title;

  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState('');
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const renameOpenedAt = useRef(0);
  // Enter and Escape unmount the input, which can still deliver a blur; only the first exit counts.
  const renameSettled = useRef(true);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: qk.sessions(machineId, projectId) });
  const fail = (what: string) => (error: unknown) =>
    toast.add({ type: 'error', title: what, description: errorMessage(error) });

  const rename = useMutation({
    mutationFn: (next: string) => patchSession(machineId, projectId, sessionId, { title: next }),
    onSuccess: invalidate,
    onError: fail('Could not rename the session'),
  });
  const archive = useMutation({
    mutationFn: (archived: boolean) => patchSession(machineId, projectId, sessionId, { archived }),
    onSuccess: invalidate,
    onError: fail('Could not change the archive state'),
  });
  const fork = useMutation({
    mutationFn: () => forkSession(machineId, projectId, sessionId),
    onSuccess: async (result) => {
      await invalidate();
      toast.add({ type: 'success', title: 'Session forked' });
      onForked?.(result.sessionId);
    },
    onError: fail('Could not fork the session'),
  });
  const remove = useMutation({
    mutationFn: () => deleteSession(machineId, projectId, sessionId),
    onSuccess: async () => {
      setConfirmingDelete(false);
      await invalidate();
      onDeleted?.();
    },
    onError: (error) => {
      setConfirmingDelete(false);
      fail('Could not delete the session')(error);
    },
  });

  const startRename = () => {
    setDraft(title);
    renameOpenedAt.current = Date.now();
    renameSettled.current = false;
    setRenaming(true);
  };

  const endRename = (commit: boolean) => {
    if (renameSettled.current) return;
    renameSettled.current = true;
    setRenaming(false);
    const next = draft.trim();
    if (commit && next !== '' && next !== title.trim()) rename.mutate(next);
  };

  const copyResume = async () => {
    try {
      await navigator.clipboard.writeText(`claude --resume ${sessionId}`);
      toast.add({ type: 'success', title: 'Command copied', description: `claude --resume ${sessionId}` });
    } catch {
      toast.add({ type: 'error', title: 'Could not copy', description: `claude --resume ${sessionId}` });
    }
  };

  const busy = rename.isPending || archive.isPending || fork.isPending || remove.isPending;

  return (
    <>
      {renaming ? (
        // Covers the nearest positioned ancestor: the sidebar row, or the title area of PageHeader.
        <div className="absolute inset-0 z-20 flex items-center bg-background px-1">
          <Input
            ref={inputRef}
            value={draft}
            maxLength={200}
            aria-label="Session title"
            className="h-10 md:h-8"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // Enter during IME composition confirms a candidate, not the rename.
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                endRename(true);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                endRename(false);
              }
            }}
            onBlur={() => {
              if (Date.now() - renameOpenedAt.current < RENAME_SETTLE_MS) {
                requestAnimationFrame(() => inputRef.current?.focus());
                return;
              }
              endRename(true);
            }}
          />
        </div>
      ) : null}

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              className={cn('size-10 shrink-0 md:size-8', triggerClassName)}
              aria-label="Session actions"
              disabled={busy}
            />
          }
        >
          <EllipsisVerticalIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60" finalFocus={() => inputRef.current ?? true}>
          <DropdownMenuItem className={ITEM_CLASS} onClick={startRename}>
            <PencilIcon />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem className={ITEM_CLASS} onClick={() => archive.mutate(!session.archived)}>
            {session.archived ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
            {session.archived ? 'Unarchive' : 'Archive'}
          </DropdownMenuItem>
          <DropdownMenuItem className={ITEM_CLASS} onClick={() => fork.mutate()}>
            <GitForkIcon />
            Fork
          </DropdownMenuItem>
          <DropdownMenuItem className={ITEM_CLASS} onClick={copyResume}>
            <CopyIcon />
            <span className="truncate">Copy claude --resume command</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem className={ITEM_CLASS} variant="destructive" onClick={() => setConfirmingDelete(true)}>
            <Trash2Icon />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog
        open={confirmingDelete}
        onOpenChange={(open) => {
          if (!remove.isPending) setConfirmingDelete(open);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this session?</AlertDialogTitle>
            <AlertDialogDescription className="min-w-0 break-words">
              “{shownTitle.length > 80 ? `${shownTitle.slice(0, 80)}…` : shownTitle}” and its whole transcript are
              deleted from the machine. It can no longer be resumed here or with claude --resume. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-10 md:h-8" disabled={remove.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              className="h-10 md:h-8"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending ? 'Deleting…' : 'Delete session'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
