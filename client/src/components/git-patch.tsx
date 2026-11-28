import type { GitDiffResponse } from '@arcremote/shared/api';
import { CodeBlock, CodeBlockContent, CodeBlockLine } from '@/components/ui/code-block';
import { cn } from '@/lib/utils';

export function GitPatch({ diff, className }: { diff: GitDiffResponse; className?: string }) {
  if (diff.patch === '') return <p className="text-muted-foreground text-xs">No textual diff.</p>;
  return (
    <>
      <CodeBlock size="sm">
        <CodeBlockContent className={cn('max-h-80', className)}>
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
  if (header) return <CodeBlockLine className="text-muted-foreground">{line}</CodeBlockLine>;
  // The line component draws its own + and − markers, so the patch's first column is dropped to keep code aligned.
  if (line.startsWith('+')) return <CodeBlockLine variant="added">{line.slice(1)}</CodeBlockLine>;
  if (line.startsWith('-')) return <CodeBlockLine variant="removed">{line.slice(1)}</CodeBlockLine>;
  if (line.startsWith(' ')) return <CodeBlockLine>{line.slice(1)}</CodeBlockLine>;
  return <CodeBlockLine className="text-muted-foreground">{line}</CodeBlockLine>;
}
