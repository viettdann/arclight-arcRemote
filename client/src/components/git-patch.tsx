import type { GitDiffResponse, GitStatusResponse } from '@arcremote/shared/api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage, gitDiff, qk } from '@/api';
import { Button } from '@/components/ui/button';
import { CodeBlock, CodeBlockContent, CodeBlockLine } from '@/components/ui/code-block';
import { Skeleton } from '@/components/ui/skeleton';
import { WrapLinesButton } from '@/components/wrap-lines-button';
import { cn } from '@/lib/utils';
import { useWrapLines } from '@/lib/wrap-lines';

export type GitFile = GitStatusResponse['files'][number];

export function GitPatch({ diff, className }: { diff: GitDiffResponse; className?: string }) {
  const wrap = useWrapLines();
  if (diff.patch === '') return <p className="text-muted-foreground text-xs">No textual diff.</p>;
  return (
    <>
      <CodeBlock size="sm">
        <CodeBlockContent wrap={wrap} className={cn('max-h-80', className)}>
          {diffLines(diff.patch).map(({ line, header }, index) => (
            <DiffLine key={index} line={line} header={header} />
          ))}
        </CodeBlockContent>
      </CodeBlock>
      {diff.truncated ? <p className="text-muted-foreground text-xs">The diff is too large and was cut off.</p> : null}
    </>
  );
}

// `---` and `+++` name the files only before a section's first hunk; inside a hunk they are removed or added lines.
function diffLines(patch: string): { line: string; header: boolean }[] {
  let inHunk = false;
  return patch
    .replace(/\n$/, '')
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git')) inHunk = false;
      else if (line.startsWith('@@')) inHunk = true;
      else if (inHunk) return { line, header: false };
      return { line, header: true };
    });
}

function DiffLine({ line, header }: { line: string; header: boolean }) {
  if (header && line.startsWith('@@')) {
    return <CodeBlockLine className="bg-diff-hunk text-muted-foreground">{line}</CodeBlockLine>;
  }
  if (header) return <CodeBlockLine className="text-muted-foreground">{line}</CodeBlockLine>;
  // The line component draws its own + and − markers, so the patch's first column is dropped to keep code aligned.
  if (line.startsWith('+')) return <CodeBlockLine variant="added">{line.slice(1)}</CodeBlockLine>;
  if (line.startsWith('-')) return <CodeBlockLine variant="removed">{line.slice(1)}</CodeBlockLine>;
  if (line.startsWith(' ')) return <CodeBlockLine>{line.slice(1)}</CodeBlockLine>;
  return <CodeBlockLine className="text-muted-foreground">{line}</CodeBlockLine>;
}

/** What changed in one file of the status: its staged part, then the part not staged. */
export function FileDiffs({
  machineId,
  projectId,
  file,
  fullPage = false,
}: {
  machineId: string;
  projectId: string;
  file: GitFile;
  /** The page around the diffs scrolls them and has the wrap button. */
  fullPage?: boolean;
}) {
  const untracked = file.index === '?' || file.worktree === '?';
  const staged = !untracked && file.index !== '.';
  const unstaged = !untracked && file.worktree !== '.';
  if (untracked) {
    return <p className="px-3 pb-3 text-muted-foreground text-xs">New file, not tracked yet. There is no diff.</p>;
  }
  return (
    <div className="flex min-w-0 flex-col gap-2 px-3 pb-3">
      {staged ? (
        <FileDiff
          machineId={machineId}
          projectId={projectId}
          path={file.path}
          staged
          label="Staged"
          fullPage={fullPage}
        />
      ) : null}
      {unstaged ? (
        <FileDiff
          machineId={machineId}
          projectId={projectId}
          path={file.path}
          staged={false}
          label="Not staged"
          fullPage={fullPage}
        />
      ) : null}
    </div>
  );
}

function FileDiff({
  machineId,
  projectId,
  path,
  staged,
  label,
  fullPage,
}: {
  machineId: string;
  projectId: string;
  path: string;
  staged: boolean;
  label: string;
  fullPage: boolean;
}) {
  const queryClient = useQueryClient();
  const diff = useQuery({
    queryKey: qk.gitDiff(machineId, projectId, path, staged),
    queryFn: async () => {
      const result = await gitDiff(machineId, projectId, path, staged);
      // An empty patch means the file changed after the status was read, by a commit for one, so its row is stale.
      if (result.patch === '') void queryClient.invalidateQueries({ queryKey: qk.gitStatus(machineId, projectId) });
      return result;
    },
  });

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-muted-foreground text-xs">
        {label}
        {!fullPage && diff.data && diff.data.patch !== '' ? <WrapLinesButton /> : null}
      </div>
      {diff.isPending ? (
        <Skeleton className="h-24 w-full" />
      ) : diff.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p className="break-words text-destructive text-xs">{errorMessage(diff.error)}</p>
          <Button variant="outline" className="h-10 md:h-8" onClick={() => diff.refetch()}>
            Try again
          </Button>
        </div>
      ) : diff.data.patch === '' ? (
        <p className="text-muted-foreground text-xs">No changes left in this file. It may have just been committed.</p>
      ) : (
        <GitPatch diff={diff.data} className={fullPage ? 'max-h-none' : undefined} />
      )}
    </div>
  );
}
