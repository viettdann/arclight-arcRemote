import type { DirsResponse, Project } from '@arcremote/shared/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftIcon, CornerLeftUpIcon, FolderIcon, LoaderCircleIcon, RefreshCwIcon } from 'lucide-react';
import { Fragment, useState } from 'react';
import { errorMessage, listDirs, openProject, qk } from '@/api';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';

const ROW_CLASS =
  'flex min-h-10 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring';

/** `/home/me/code` as the paths its breadcrumb steps open: `/`, `/home`, `/home/me`, `/home/me/code`. */
function crumbs(path: string): { name: string; path: string }[] {
  const names = path.split('/').filter((part) => part !== '');
  return [{ name: '/', path: '/' }, ...names.map((name, i) => ({ name, path: `/${names.slice(0, i + 1).join('/')}` }))];
}

export function FolderPicker({
  machineId,
  open,
  onOpenChange,
  onOpened,
}: {
  machineId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpened?: (project: Project) => void;
}) {
  const queryClient = useQueryClient();
  // `undefined` asks the machine for its home directory.
  const [path, setPath] = useState<string | undefined>(undefined);
  // A failed listing carries no parent, so the back button returns to the last directory that did load.
  const [lastLoaded, setLastLoaded] = useState<string | undefined>(undefined);

  const dirs = useQuery({
    queryKey: qk.dirs(machineId, path),
    queryFn: () => listDirs(machineId, path),
    enabled: open,
  });

  const openHere = useMutation({
    mutationFn: (target: string) => openProject(machineId, target),
    onSuccess: async (project) => {
      await queryClient.invalidateQueries({ queryKey: qk.projects(machineId) });
      setPath(undefined);
      setLastLoaded(undefined);
      onOpenChange(false);
      onOpened?.(project);
    },
  });

  const go = (next: string | undefined) => {
    openHere.reset();
    // Only a directory that loaded is remembered: leaving a failed listing must keep the last good one.
    if (dirs.data) setLastLoaded(dirs.data.path);
    setPath(next);
  };

  const handleOpenChange = (next: boolean) => {
    if (openHere.isPending) return;
    if (!next) {
      openHere.reset();
      setPath(undefined);
      setLastLoaded(undefined);
    }
    onOpenChange(next);
  };

  // While a level loads or after it failed, the breadcrumb shows the path that was asked for; home has no path until it loads.
  const shownPath = dirs.data?.path ?? path;
  const steps = shownPath !== undefined ? crumbs(shownPath) : [];

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-md" showCloseButton={false}>
        <DialogHeader className="min-w-0">
          <DialogTitle>Open a folder</DialogTitle>
          <DialogDescription>Pick the folder Claude Code works in on this machine.</DialogDescription>
        </DialogHeader>

        <div className="flex min-w-0 flex-col gap-2">
          {steps.length > 0 ? (
            <Breadcrumb className="min-w-0">
              <BreadcrumbList className="gap-x-1 gap-y-0 sm:gap-x-1">
                {steps.map((step, index) => (
                  <Fragment key={step.path}>
                    {index > 0 ? <BreadcrumbSeparator /> : null}
                    <BreadcrumbItem className="min-w-0">
                      {index === steps.length - 1 ? (
                        <BreadcrumbPage className="wrap-anywhere py-2">{step.name}</BreadcrumbPage>
                      ) : (
                        <BreadcrumbLink
                          render={<button type="button" />}
                          className="min-h-10 min-w-6 wrap-anywhere rounded-md px-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => go(step.path)}
                        >
                          {step.name}
                        </BreadcrumbLink>
                      )}
                    </BreadcrumbItem>
                  </Fragment>
                ))}
              </BreadcrumbList>
            </Breadcrumb>
          ) : null}

          <div className="h-[45svh] min-w-0 overflow-y-auto rounded-lg border p-1">
            {dirs.isPending ? (
              <div className="flex flex-col gap-2 p-1" role="status" aria-label="Loading folders">
                <Skeleton className="h-8 w-2/3" />
                <Skeleton className="h-8 w-1/2" />
                <Skeleton className="h-8 w-3/4" />
                <Skeleton className="h-8 w-1/3" />
              </div>
            ) : dirs.isError ? (
              <div className="flex flex-col items-start gap-3 p-2">
                <p role="alert" className="break-words text-destructive text-sm">
                  {errorMessage(dirs.error)}
                </p>
                <div className="flex flex-wrap gap-2">
                  {path !== undefined ? (
                    <Button
                      variant="outline"
                      className="h-10 md:h-8"
                      onClick={() => go(lastLoaded === path ? undefined : lastLoaded)}
                    >
                      <ArrowLeftIcon />
                      Back
                    </Button>
                  ) : null}
                  <Button variant="outline" className="h-10 md:h-8" onClick={() => dirs.refetch()}>
                    <RefreshCwIcon />
                    Try again
                  </Button>
                </div>
              </div>
            ) : (
              <DirList dirs={dirs.data} onGo={go} />
            )}
          </div>

          {openHere.isError ? (
            <p role="alert" className="break-words text-destructive text-sm">
              {errorMessage(openHere.error)}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            className="h-10 md:h-8"
            disabled={openHere.isPending}
            onClick={() => handleOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            className="h-10 min-w-0 md:h-8"
            disabled={!dirs.data || openHere.isPending}
            onClick={() => dirs.data && openHere.mutate(dirs.data.path)}
          >
            {openHere.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
            {openHere.isPending ? 'Opening…' : 'Open here'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DirList({ dirs, onGo }: { dirs: DirsResponse; onGo: (path: string) => void }) {
  const base = dirs.path === '/' ? '' : dirs.path;
  const parent = dirs.parent;
  return (
    <ul className="flex min-w-0 flex-col">
      {parent !== null ? (
        <li>
          <button type="button" className={ROW_CLASS} onClick={() => onGo(parent)}>
            <CornerLeftUpIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-muted-foreground">Parent folder</span>
          </button>
        </li>
      ) : null}
      {dirs.entries.length === 0 ? (
        <li className="px-2 py-3 text-muted-foreground text-sm">No folders here</li>
      ) : (
        dirs.entries.map((entry) => (
          <li key={entry.name} className="min-w-0">
            <button type="button" className={ROW_CLASS} onClick={() => onGo(`${base}/${entry.name}`)}>
              <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 wrap-anywhere">{entry.name}</span>
            </button>
          </li>
        ))
      )}
    </ul>
  );
}
