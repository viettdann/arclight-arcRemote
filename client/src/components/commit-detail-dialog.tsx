import type { GitCommitDetailResponse, GitLogEntry } from '@arcremote/shared/api';
import { useQuery } from '@tanstack/react-query';
import {
  CalendarIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  FileTextIcon,
  GitMergeIcon,
  HistoryIcon,
  LoaderCircleIcon,
  SearchIcon,
  UserIcon,
  XIcon,
} from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { errorMessage, gitCommitDetail, qk } from '@/api';
import { CopyButton } from '@/components/copy-field';
import { DiffStats, PathLabel } from '@/components/file-labels';
import { GitPatch } from '@/components/git-patch';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { WrapLinesButton } from '@/components/wrap-lines-button';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';

type CommitFile = GitCommitDetailResponse['files'][number];
type MobileView = 'commits' | 'files' | 'diff';

const FILE_FILTER_MIN_FILES = 9;
const BODY_CLAMP_LINES = 3;
const STATUS_TONE: Record<string, string> = {
  A: 'bg-success/15 text-success',
  D: 'bg-destructive/10 text-destructive',
  M: 'bg-warning/15 text-warning',
};

export function formatCommitDate(value: string, withTime = false): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(
    undefined,
    withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' },
  );
}

/** One patch section per file in `files` order, or null when they can't be paired and only the whole patch can be shown. */
function fileSections(detail: GitCommitDetailResponse): string[] | null {
  const sections = detail.patch.split(/^(?=diff --git )/m).filter((section) => section !== '');
  // A cut patch has fewer sections than files; a type change (file to symlink) is one file with two sections.
  const paired = detail.truncated ? sections.length <= detail.files.length : sections.length === detail.files.length;
  return paired ? sections : null;
}

export function CommitDetailDialog({
  machineId,
  projectId,
  openHash,
  entries,
  onClose,
}: {
  machineId: string;
  projectId: string;
  openHash: string;
  /** The panel's recent commits, listed in the history rail. */
  entries: GitLogEntry[];
  onClose: () => void;
}) {
  const isMobile = useIsMobile();
  const [railOpen, setRailOpen] = useState(() => window.matchMedia('(min-width: 1280px)').matches);
  const [selectedHash, setSelectedHash] = useState(openHash);
  const [mobileView, setMobileView] = useState<MobileView>('files');
  const [picked, setPicked] = useState<{ hash: string; path: string } | null>(null);
  const [fileQuery, setFileQuery] = useState('');

  const detailQuery = useQuery({
    queryKey: qk.gitCommitDetail(machineId, projectId, selectedHash),
    queryFn: () => gitCommitDetail(machineId, projectId, selectedHash),
    // A commit never changes under its hash.
    staleTime: Number.POSITIVE_INFINITY,
  });
  const detail = detailQuery.data ?? null;
  const sections = useMemo(() => (detail ? fileSections(detail) : null), [detail]);
  const selectedPath = detail && picked?.hash === detail.hash ? picked.path : (detail?.files[0]?.path ?? null);
  const activeIndex = detail ? detail.files.findIndex((file) => file.path === selectedPath) : -1;

  const filteredFiles = useMemo(() => {
    const files = detail?.files ?? [];
    const query = fileQuery.trim().toLowerCase();
    return query === '' ? files : files.filter((file) => file.path.toLowerCase().includes(query));
  }, [detail, fileQuery]);

  const selectCommit = (hash: string) => {
    setSelectedHash(hash);
    // The filter is hidden on small commits, so a query carried over from a larger one could leave an empty list.
    setFileQuery('');
    if (isMobile) setMobileView('files');
  };
  const selectFile = (path: string) => {
    if (detail) setPicked({ hash: detail.hash, path });
    if (isMobile) setMobileView('diff');
  };

  const loadState = detailQuery.isPending ? (
    <StateMessage>
      <LoaderCircleIcon className="size-4 animate-spin" />
      Loading commit…
    </StateMessage>
  ) : detailQuery.isError ? (
    <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 p-6">
      <p className="break-words text-destructive text-sm">{errorMessage(detailQuery.error)}</p>
      <Button variant="outline" className="h-10 md:h-8" onClick={() => detailQuery.refetch()}>
        Try again
      </Button>
    </div>
  ) : null;

  const fileList = detail ? (
    <FileList
      detail={detail}
      files={filteredFiles}
      fileQuery={fileQuery}
      onFileQuery={setFileQuery}
      selectedPath={selectedPath}
      onSelect={selectFile}
    />
  ) : null;

  const diffArea = detail ? <DiffArea detail={detail} sections={sections} index={activeIndex} /> : null;

  const commitList = (
    <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
      {entries.map((entry) => (
        <li key={entry.hash}>
          <button
            type="button"
            onClick={() => selectCommit(entry.hash)}
            title={`${entry.author} · ${entry.subject}`}
            className={cn(
              'flex w-full flex-col gap-0.5 rounded-md px-2.5 py-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring',
              entry.hash === selectedHash && 'bg-muted',
            )}
          >
            <span className="line-clamp-2 wrap-anywhere font-medium text-sm">{entry.subject}</span>
            <span className="flex min-w-0 items-center gap-2 text-muted-foreground text-xs">
              <span className="shrink-0 font-mono">{entry.hash.slice(0, 7)}</span>
              <span className="min-w-0 flex-1 truncate">{entry.author}</span>
              <span className="shrink-0 whitespace-nowrap tabular-nums">{formatCommitDate(entry.date)}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );

  const closeButton = (
    <Button variant="ghost" size="icon" className="size-10 shrink-0 md:size-8" title="Close" onClick={onClose}>
      <XIcon />
    </Button>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="top-0 left-0 flex h-dvh max-h-dvh max-w-full translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none p-0 ring-0 sm:max-w-full md:top-1/2 md:left-1/2 md:h-[90dvh] md:max-h-[calc(100dvh-2rem)] md:max-w-[min(90rem,calc(100%-2rem))] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-xl md:ring-1"
      >
        {isMobile ? (
          mobileView === 'commits' ? (
            <>
              <div className="flex h-14 shrink-0 items-center justify-between border-b pr-2 pl-4">
                <span className="font-medium text-sm">Commits</span>
                {closeButton}
              </div>
              {commitList}
            </>
          ) : mobileView === 'files' ? (
            <>
              <div className="flex h-14 shrink-0 items-center gap-2 border-b px-2">
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-10"
                  title="Back to commits"
                  onClick={() => setMobileView('commits')}
                >
                  <ChevronLeftIcon />
                </Button>
                <span className="min-w-0 flex-1 truncate font-medium text-sm">Commit</span>
                {closeButton}
              </div>
              {loadState}
              {detail ? (
                <>
                  <div className="max-h-[45%] shrink-0 overflow-y-auto border-b p-4">
                    <CommitMeta key={detail.hash} detail={detail} />
                  </div>
                  {fileList}
                </>
              ) : null}
            </>
          ) : (
            <>
              <div className="flex h-14 shrink-0 items-center gap-2 border-b px-2">
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-10"
                  title="Back to files"
                  onClick={() => setMobileView('files')}
                >
                  <ChevronLeftIcon />
                </Button>
                <span className="min-w-0 flex-1 truncate font-medium text-sm">
                  {detail?.message.split('\n')[0] ?? 'Diff'}
                </span>
                {closeButton}
              </div>
              {loadState ?? diffArea}
            </>
          )
        ) : (
          <>
            <div className="flex shrink-0 items-start gap-2 border-b p-3">
              <Button
                variant="ghost"
                size="icon-sm"
                className={cn('shrink-0', railOpen && 'bg-muted')}
                title={railOpen ? 'Hide commit history' : 'Show commit history'}
                onClick={() => setRailOpen(!railOpen)}
              >
                <HistoryIcon />
              </Button>
              <div className="min-w-0 flex-1 px-1 pt-0.5">
                {detail ? (
                  <CommitMeta key={detail.hash} detail={detail} />
                ) : (
                  <span className="font-mono text-muted-foreground text-xs">{selectedHash}</span>
                )}
              </div>
              {closeButton}
            </div>
            <div className="flex min-h-0 flex-1">
              {railOpen ? (
                <aside className="flex w-72 shrink-0 flex-col border-r">
                  <div className="flex h-10 shrink-0 items-center gap-2 border-b px-4 text-muted-foreground text-xs">
                    <span className="font-medium uppercase tracking-wider">Commits</span>
                    <span className="tabular-nums">{entries.length}</span>
                  </div>
                  {commitList}
                </aside>
              ) : null}
              {loadState}
              {detail ? (
                <>
                  <div className="flex w-64 shrink-0 flex-col border-r lg:w-80">{fileList}</div>
                  {diffArea}
                </>
              ) : null}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function StateMessage({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 items-center justify-center gap-2 p-6 text-muted-foreground text-sm">
      {children}
    </div>
  );
}

function StatusLetter({ status }: { status: string }) {
  return (
    <span
      className={cn(
        'flex size-5 shrink-0 items-center justify-center rounded font-bold font-mono text-[10px]',
        STATUS_TONE[status] ?? 'bg-muted text-muted-foreground',
      )}
    >
      {status}
    </span>
  );
}

function filePathText(file: CommitFile): string {
  return file.origPath ? `${file.origPath} → ${file.path}` : file.path;
}

function CommitMeta({ detail }: { detail: GitCommitDetailResponse }) {
  const [bodyOpen, setBodyOpen] = useState(false);
  const [subject = '', ...rest] = detail.message.split('\n');
  const body = rest.join('\n').trim();
  const bodyLong = body.split('\n').length > BODY_CLAMP_LINES || body.length > 80 * BODY_CLAMP_LINES;

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <DialogTitle className="wrap-anywhere font-semibold leading-snug">{subject}</DialogTitle>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
        <CopyButton value={detail.hash} what="commit hash" className="h-8 font-mono text-xs md:h-6">
          {detail.hash.slice(0, 7)}
        </CopyButton>
        <span className="flex min-w-0 items-center gap-1" title={detail.email}>
          <UserIcon className="size-3 shrink-0" />
          <span className="max-w-64 truncate">{detail.author}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1 tabular-nums">
          <CalendarIcon className="size-3" />
          {formatCommitDate(detail.date, true)}
        </span>
        {detail.parents.length > 1 ? (
          <span className="flex shrink-0 items-center gap-1">
            <GitMergeIcon className="size-3" />
            Merge of <span className="font-mono">{detail.parents.map((parent) => parent.slice(0, 7)).join(' + ')}</span>
          </span>
        ) : null}
      </div>
      {body === '' ? null : (
        <div className="max-w-3xl pt-0.5">
          <p
            className={cn(
              'wrap-anywhere whitespace-pre-wrap text-muted-foreground text-sm leading-relaxed',
              bodyOpen ? 'max-h-[40dvh] overflow-y-auto' : 'line-clamp-3',
            )}
          >
            {body}
          </p>
          {bodyLong ? (
            <button
              type="button"
              onClick={() => setBodyOpen(!bodyOpen)}
              className="mt-1 flex items-center gap-0.5 rounded font-medium text-xs hover:underline"
            >
              <ChevronDownIcon className={cn('size-3.5 transition-transform', bodyOpen && 'rotate-180')} />
              {bodyOpen ? 'Show less' : 'Show full message'}
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

function FileList({
  detail,
  files,
  fileQuery,
  onFileQuery,
  selectedPath,
  onSelect,
}: {
  detail: GitCommitDetailResponse;
  files: CommitFile[];
  fileQuery: string;
  onFileQuery: (query: string) => void;
  selectedPath: string | null;
  onSelect: (path: string) => void;
}) {
  const total = detail.files.length;
  const firstParent = detail.parents.length > 1 ? detail.parents[0] : undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
        <span className="shrink-0 font-medium text-muted-foreground text-xs uppercase tracking-wider">
          {total} {total === 1 ? 'file' : 'files'}
        </span>
        <DiffStats
          added={detail.files.reduce((sum, file) => sum + file.additions, 0)}
          removed={detail.files.reduce((sum, file) => sum + file.deletions, 0)}
        />
        {firstParent ? (
          <span
            title="Merge commits are diffed against their first parent."
            className="shrink-0 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
          >
            vs first parent {firstParent.slice(0, 7)}
          </span>
        ) : null}
      </div>
      {total >= FILE_FILTER_MIN_FILES ? (
        <div className="shrink-0 px-2 pt-2">
          <div className="relative">
            <SearchIcon className="absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="Filter files…"
              value={fileQuery}
              onChange={(event) => onFileQuery(event.target.value)}
              className="h-10 pl-8 text-xs md:h-8"
            />
          </div>
        </div>
      ) : null}
      <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
        {files.map((file) => (
          <li key={file.path}>
            <button
              type="button"
              onClick={() => onSelect(file.path)}
              title={filePathText(file)}
              className={cn(
                'flex min-h-10 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring md:min-h-8',
                file.path === selectedPath && 'bg-muted',
              )}
            >
              <StatusLetter status={file.status} />
              <span className="flex min-w-0 flex-1">
                <PathLabel path={file.path} />
              </span>
              <DiffStats added={file.additions} removed={file.deletions} />
            </button>
          </li>
        ))}
        {total === 0 ? <li className="px-2 py-4 text-center text-muted-foreground text-xs">No file changes.</li> : null}
        {total > 0 && files.length === 0 ? (
          <li className="px-2 py-4 text-center text-muted-foreground text-xs">No files match.</li>
        ) : null}
      </ul>
    </div>
  );
}

function DiffArea({
  detail,
  sections,
  index,
}: {
  detail: GitCommitDetailResponse;
  sections: string[] | null;
  index: number;
}) {
  const file = detail.files[index];
  if (sections === null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1 overflow-auto p-2">
        <div className="flex items-center justify-between gap-2 text-muted-foreground text-xs">
          <p>The diff can't be split by file; it shows the whole commit.</p>
          <WrapLinesButton />
        </div>
        <GitPatch diff={detail} className="max-h-none" />
      </div>
    );
  }
  if (file === undefined) {
    return (
      <StateMessage>
        <FileTextIcon className="size-4" />
        No file selected.
      </StateMessage>
    );
  }
  const patch = sections[index];
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b bg-muted/40 pr-1 pl-4">
        <StatusLetter status={file.status} />
        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={filePathText(file)}>
          {filePathText(file)}
        </span>
        <DiffStats added={file.additions} removed={file.deletions} />
        {file.binary || patch === undefined ? null : <WrapLinesButton />}
      </div>
      {file.binary ? (
        <StateMessage>
          <FileTextIcon className="size-4" />
          Binary file, no text diff to show.
        </StateMessage>
      ) : patch === undefined ? (
        <StateMessage>The commit is too large; this file's diff was cut off.</StateMessage>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-2">
          <GitPatch
            diff={{ patch, truncated: detail.truncated && index === sections.length - 1 }}
            className="max-h-none"
          />
        </div>
      )}
    </div>
  );
}
