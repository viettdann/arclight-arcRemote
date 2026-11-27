// Past this the ranking is already choosing between thousands of candidates and the rest cannot win.
const SCAN_LIMIT = 4_000;

// `--no-require-git` applies .gitignore even when the project is not a repo, which no static denylist can match.
const LIST_ARGV = ['rg', '--files', '--hidden', '--no-require-git', '--glob=!.git/'];

export class RipgrepUnavailableError extends Error {
  constructor() {
    super('arcremote-mentions: ripgrep is not installed on this machine');
    this.name = 'RipgrepUnavailableError';
  }
}

let ripgrepProbe: Promise<boolean> | null = null;

/** Whether `rg` is on PATH; probed once per process. */
export function ripgrepAvailable(): Promise<boolean> {
  ripgrepProbe ??= (async () => {
    try {
      const proc = Bun.spawn(['rg', '--version'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
      return (await proc.exited) === 0;
    } catch {
      return false;
    }
  })();
  return ripgrepProbe;
}

// Each character is its own hop, which is the same subsequence rule the ranking applies afterwards.
function fuzzyPattern(needle: string): string {
  return [...needle].map((char) => char.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&')).join('.*');
}

async function readLines(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<{ lines: string[]; truncated: boolean }> {
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let rest = '';
  let truncated = false;
  for await (const chunk of stream) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = parts.pop() ?? '';
    for (const line of parts) {
      if (line !== '') lines.push(line);
      if (lines.length >= limit) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }
  if (!truncated && rest !== '') lines.push(rest);
  return { lines, truncated };
}

export interface ListOptions {
  signal?: AbortSignal;
}

/** rg walks the tree and applies the ignore rules; the caller only ever ranks what comes back. */
export async function listProjectFiles(
  root: string,
  needle: string,
  options: ListOptions = {},
): Promise<{ files: string[]; truncated: boolean }> {
  // An already-aborted signal never fires `abort`, so without this the walk would start for a request nobody waits on.
  if (options.signal?.aborted) return { files: [], truncated: false };
  let list: Bun.Subprocess<'ignore', 'pipe', 'ignore'>;
  try {
    list = Bun.spawn(LIST_ARGV, { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
  } catch {
    throw new RipgrepUnavailableError();
  }
  let filter: Bun.Subprocess<ReadableStream<Uint8Array>, 'pipe', 'ignore'> | null = null;
  try {
    if (needle !== '') {
      filter = Bun.spawn(['rg', '--ignore-case', '--regexp', fuzzyPattern(needle)], {
        stdin: list.stdout,
        stdout: 'pipe',
        stderr: 'ignore',
      });
    }
  } catch {
    // The walk is already running and its stdout has no reader; leaving it would orphan an rg over the whole tree.
    list.kill();
    throw new RipgrepUnavailableError();
  }
  const stop = (): void => {
    filter?.kill();
    list.kill();
  };
  options.signal?.addEventListener('abort', stop, { once: true });
  try {
    // The cap lands after the filter: capping the raw walk truncates in directory order and can drop the file being typed.
    const read = await readLines((filter ?? list).stdout, SCAN_LIMIT);
    return { files: read.lines, truncated: read.truncated };
  } finally {
    options.signal?.removeEventListener('abort', stop);
    stop();
  }
}
