import type { DirSearchResponse, Project } from '@arcremote/shared/api';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftIcon, CornerLeftUpIcon, FolderIcon, LoaderCircleIcon, RefreshCwIcon } from 'lucide-react';
import { type FormEvent, Fragment, useState } from 'react';
import { ApiError, errorMessage, listDirs, openProject, qk, searchDirs } from '@/api';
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
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useDebounced } from '@/hooks/use-debounced';

const PATH_DEBOUNCE_MS = 150;
const SEARCH_DEBOUNCE_MS = 250;

// What the machine resolves as a path; anything else typed is a folder search.
const TYPED_PATH = /^(\/|~$|~\/)/;

const ROW_CLASS =
  'flex min-h-10 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring';

/** `/home/me/code` as the paths its breadcrumb steps open: `/`, `/home`, `/home/me`, `/home/me/code`. */
function crumbs(path: string): { name: string; path: string }[] {
  const names = path.split('/').filter((part) => part !== '');
  return [{ name: '/', path: '/' }, ...names.map((name, i) => ({ name, path: `/${names.slice(0, i + 1).join('/')}` }))];
}

/** `~/code/arc` splits into the folder to list, `~/code/`, and the name being typed in it, `arc`. */
function splitTypedPath(typed: string): { dir: string; partial: string } {
  if (typed === '~') return { dir: '~', partial: '' };
  const at = typed.lastIndexOf('/');
  return { dir: typed.slice(0, at + 1), partial: typed.slice(at + 1) };
}

function joinPath(root: string, relative: string): string {
  return root === '/' ? `/${relative}` : `${root}/${relative}`;
}

function searchErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === 'ripgrep_unavailable') {
    return 'ripgrep is not installed on this machine, so folders cannot be searched. Paste a path instead.';
  }
  // An arcremote older than the search route answers with a plain 404.
  if (error instanceof ApiError && error.status === 404 && error.code !== 'dir_not_found') {
    return 'Update arcremote on this machine to search folders. Paste a path instead.';
  }
  return errorMessage(error);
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
  const [query, setQuery] = useState('');

  const typed = query.trim();
  const typedPath = TYPED_PATH.test(typed) ? splitTypedPath(typed) : null;
  const searching = typedPath === null && typed !== '';
  const debouncedPathDir = useDebounced(typedPath?.dir, PATH_DEBOUNCE_MS);
  const debouncedSearch = useDebounced(searching ? typed : '', SEARCH_DEBOUNCE_MS);
  // A typed path lists the folder it is in, so the rows complete the name being typed.
  const listPath = typedPath !== null ? (debouncedPathDir ?? path) : path;

  const dirs = useQuery({
    queryKey: qk.dirs(machineId, listPath),
    queryFn: () => listDirs(machineId, listPath),
    enabled: open,
    // Each keystroke of a path asks for a folder; keeping the last listing stops the rows from flashing to a skeleton.
    placeholderData: typedPath !== null ? keepPreviousData : undefined,
  });

  // The search walks the folder the picker is showing; before that listing loads, the requested one (home when undefined).
  const searchRoot = searching ? (dirs.data?.path ?? path) : undefined;
  const search = useQuery({
    queryKey: qk.dirSearch(machineId, searchRoot, debouncedSearch),
    queryFn: ({ signal }) => searchDirs(machineId, searchRoot, debouncedSearch, signal),
    enabled: open && searching && debouncedSearch !== '',
  });
  const searchSettled = searching && debouncedSearch === typed && search.isSuccess;

  const openHere = useMutation({
    mutationFn: (target: string) => openProject(machineId, target),
    onSuccess: async (project) => {
      await queryClient.invalidateQueries({ queryKey: qk.projects(machineId) });
      setPath(undefined);
      setLastLoaded(undefined);
      setQuery('');
      onOpenChange(false);
      onOpened?.(project);
    },
  });

  const go = (next: string | undefined) => {
    openHere.reset();
    // Only a directory that loaded is remembered: leaving a failed listing must keep the last good one.
    if (dirs.data) setLastLoaded(dirs.data.path);
    setPath(next);
    setQuery('');
  };

  const openTarget = typedPath !== null ? typed : dirs.data?.path;

  // Enter opens a typed path or the folder shown, and steps into the best match of a search.
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (openHere.isPending) return;
    if (searching) {
      const best = searchSettled ? search.data?.matches[0] : undefined;
      if (best !== undefined && search.data) go(joinPath(search.data.root, best.path));
      return;
    }
    if (openTarget !== undefined) openHere.mutate(openTarget);
  };

  const handleOpenChange = (next: boolean) => {
    if (openHere.isPending) return;
    if (!next) {
      openHere.reset();
      setPath(undefined);
      setLastLoaded(undefined);
      setQuery('');
    }
    onOpenChange(next);
  };

  // While a level loads or after it failed, the breadcrumb shows the path that was asked for; home has no path until it loads.
  const shownPath = dirs.data?.path ?? listPath;
  // A typed `~/...` is only known as an absolute path once the machine has resolved it.
  const steps = shownPath?.startsWith('/') ? crumbs(shownPath) : [];

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md" showCloseButton={false}>
        <DialogHeader className="min-w-0">
          <DialogTitle>Open a folder</DialogTitle>
          <DialogDescription>Pick the folder Claude Code works in on this machine.</DialogDescription>
        </DialogHeader>

        <div className="flex min-w-0 flex-col gap-2">
          <form onSubmit={handleSubmit}>
            <Input
              value={query}
              onChange={(event) => {
                openHere.reset();
                setQuery(event.target.value);
              }}
              placeholder="Paste a path or search folders"
              className="h-10 md:h-8"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
            />
          </form>

          {steps.length > 0 ? <PathBreadcrumb steps={steps} onGo={go} /> : null}

          <div className="h-[45dvh] min-w-0 overflow-y-auto rounded-lg border p-1">
            {searching ? (
              searchSettled && search.data ? (
                <SearchResults result={search.data} onGo={go} />
              ) : search.isError && debouncedSearch === typed ? (
                <p className="break-words p-2 text-destructive text-sm">{searchErrorMessage(search.error)}</p>
              ) : (
                <div className="flex items-center gap-2 p-2 text-muted-foreground text-sm">
                  <LoaderCircleIcon className="size-4 animate-spin" />
                  Searching {dirs.data?.path ?? 'folders'}…
                </div>
              )
            ) : dirs.isPending ? (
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
                  {typedPath === null && path !== undefined ? (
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
              <DirList
                parent={typedPath === null ? dirs.data.parent : null}
                names={dirs.data.entries
                  .map((entry) => entry.name)
                  .filter((name) => typedPath === null || name.toLowerCase().includes(typedPath.partial.toLowerCase()))}
                onParent={go}
                // The rows may still be the previous listing while the typed folder loads, so the completion uses the folder they came from.
                onPick={(name) =>
                  typedPath !== null
                    ? setQuery(`${joinPath(dirs.data.path, name)}/`)
                    : go(joinPath(dirs.data.path, name))
                }
              />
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
            disabled={openTarget === undefined || openHere.isPending}
            onClick={() => openTarget !== undefined && openHere.mutate(openTarget)}
          >
            {openHere.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
            {openHere.isPending ? 'Opening…' : typedPath !== null ? 'Open path' : 'Open here'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The folder being shown, each step above it a button that goes there. */
export function PathBreadcrumb({
  steps,
  onGo,
}: {
  steps: { name: string; path: string }[];
  onGo: (path: string) => void;
}) {
  return (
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
                  onClick={() => onGo(step.path)}
                >
                  {step.name}
                </BreadcrumbLink>
              )}
            </BreadcrumbItem>
          </Fragment>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
}

export function DirList({
  parent,
  names,
  onParent,
  onPick,
}: {
  parent: string | null;
  names: string[];
  onParent: (path: string) => void;
  onPick: (name: string) => void;
}) {
  return (
    <ul className="flex min-w-0 flex-col">
      {parent !== null ? (
        <li>
          <button type="button" className={ROW_CLASS} onClick={() => onParent(parent)}>
            <CornerLeftUpIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-muted-foreground">Parent folder</span>
          </button>
        </li>
      ) : null}
      {names.length === 0 ? (
        <li className="px-2 py-3 text-muted-foreground text-sm">No folders here</li>
      ) : (
        names.map((name) => (
          <li key={name} className="min-w-0">
            <button type="button" className={ROW_CLASS} onClick={() => onPick(name)}>
              <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 wrap-anywhere">{name}</span>
            </button>
          </li>
        ))
      )}
    </ul>
  );
}

function SearchResults({ result, onGo }: { result: DirSearchResponse; onGo: (path: string) => void }) {
  return (
    <ul className="flex min-w-0 flex-col">
      {result.matches.length === 0 ? (
        <li className="px-2 py-3 text-muted-foreground text-sm">No matching folders in {result.root}</li>
      ) : (
        result.matches.map((match) => (
          <li key={match.path} className="min-w-0">
            <button type="button" className={ROW_CLASS} onClick={() => onGo(joinPath(result.root, match.path))}>
              <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 wrap-anywhere">{match.path}</span>
            </button>
          </li>
        ))
      )}
      {result.truncated ? (
        <li className="px-2 py-3 text-muted-foreground text-xs">The search stopped early; type more to narrow it.</li>
      ) : null}
    </ul>
  );
}
