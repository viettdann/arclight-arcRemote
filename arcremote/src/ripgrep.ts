import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeMentionQuery } from '@arcremote/shared/file-rank';

// Past this the ranking is already choosing between thousands of candidates and the rest cannot win.
const SCAN_LIMIT = 4_000;

// `--no-require-git` applies .gitignore even when the project is not a repo, which no static denylist can match.
const LIST_ARGV = ['rg', '--files', '--hidden', '--no-require-git', '--glob=!.git/'];

// Root folders that hold notes worth mentioning but are often gitignored; `.claude` stays out because it can hold whole worktrees.
const WELL_KNOWN_DIRS = ['docs', 'plans', 'notes', 'specs'];

// Only VCS ignores are dropped, so `.ignore`/`.rgignore` still apply; node_modules covers a docs site whose deps the root .gitignore hid.
const WELL_KNOWN_LIST_ARGV = ['rg', '--files', '--hidden', '--no-ignore-vcs', '--glob=!.git/', '--glob=!node_modules/'];

// Hidden folders are left out because $HOME's caches would swamp the walk, and the depth bounds a search rooted at `/`.
const DIR_LIST_ARGV = ['rg', '--files', '--no-require-git', '--max-depth=8'];

// A folder search started from $HOME or `/` with few hits would otherwise walk the whole disk.
const DIR_SEARCH_TIMEOUT_MS = 8_000;

export class RipgrepUnavailableError extends Error {
  constructor() {
    super('arcremote-ripgrep: ripgrep is not installed on this machine');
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

// Lines are deduplicated before they count toward the limit, so a folder holding thousands of files takes one slot.
async function readLines(
  stream: ReadableStream<Uint8Array>,
  limit = Number.POSITIVE_INFINITY,
  onLine?: () => void,
): Promise<{ lines: string[]; truncated: boolean }> {
  const decoder = new TextDecoder();
  const lines = new Set<string>();
  const add = (line: string): void => {
    if (line === '' || lines.has(line)) return;
    lines.add(line);
    onLine?.();
  };
  let rest = '';
  let truncated = false;
  for await (const chunk of stream) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = parts.pop() ?? '';
    for (const line of parts) {
      add(line);
      if (lines.size >= limit) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }
  if (!truncated) add(rest);
  return { lines: [...lines], truncated };
}

/** Runs `listArgv` in `root`, optionally piped through `filterArgv`, and reads up to SCAN_LIMIT distinct lines. */
async function runRipgrep(
  root: string,
  listArgv: string[],
  filterArgv: string[] | null,
  signal: AbortSignal | undefined,
): Promise<{ lines: string[]; truncated: boolean }> {
  // An already-aborted signal never fires `abort`, so without this the walk would start for a request nobody waits on.
  if (signal?.aborted) return { lines: [], truncated: false };
  let list: Bun.Subprocess<'ignore', 'pipe', 'ignore'>;
  try {
    list = Bun.spawn(listArgv, { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
  } catch {
    throw new RipgrepUnavailableError();
  }
  let filter: Bun.Subprocess<ReadableStream<Uint8Array>, 'pipe', 'ignore'> | null = null;
  try {
    if (filterArgv !== null) {
      filter = Bun.spawn(filterArgv, { stdin: list.stdout, stdout: 'pipe', stderr: 'ignore' });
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
  signal?.addEventListener('abort', stop, { once: true });
  try {
    // The cap lands after the filter: capping the raw walk truncates in directory order and can drop the file being typed.
    return await readLines((filter ?? list).stdout, SCAN_LIMIT);
  } finally {
    signal?.removeEventListener('abort', stop);
    stop();
  }
}

export interface ListOptions {
  signal?: AbortSignal;
}

async function existingWellKnownDirs(root: string): Promise<string[]> {
  const found = await Promise.all(
    WELL_KNOWN_DIRS.map(async (dir) => ((await stat(join(root, dir)).catch(() => null))?.isDirectory() ? dir : null)),
  );
  return found.filter((dir) => dir !== null);
}

interface IndexedPaths {
  paths: string[];
  lower: string[];
}

interface ProjectListing {
  main: IndexedPaths;
  extra: IndexedPaths;
}

type ProjectFilesEntry =
  | { kind: 'pending'; walk: Promise<ProjectListing | null> }
  | { kind: 'ready'; listing: ProjectListing; expiresAt: number }
  | { kind: 'tooLarge'; expiresAt: number };

// Counted from walk completion; a file created meanwhile stays out of the suggestions until it ends.
const PROJECT_FILES_TTL_MS = 10_000;

// 272,800 paths held about 38 MB, so this caps one cached listing near 70 MB.
const PROJECT_FILES_MAX_PATHS = 500_000;

const PROJECT_FILES_WALK_TIMEOUT_MS = 15_000;

const projectFiles = new Map<string, ProjectFilesEntry>();

function indexPaths(paths: string[]): IndexedPaths {
  return { paths, lower: paths.map((path) => path.toLowerCase()) };
}

/** Both walks unfiltered and uncapped; null when they pass PROJECT_FILES_MAX_PATHS or PROJECT_FILES_WALK_TIMEOUT_MS. */
async function walkProjectFiles(root: string): Promise<ProjectListing | null> {
  const wellKnown = await existingWellKnownDirs(root);
  const argvs = wellKnown.length === 0 ? [LIST_ARGV] : [LIST_ARGV, [...WELL_KNOWN_LIST_ARGV, '--', ...wellKnown]];
  const procs: Bun.Subprocess<'ignore', 'pipe', 'ignore'>[] = [];
  const stop = (): void => {
    for (const proc of procs) proc.kill();
  };
  try {
    for (const argv of argvs) {
      procs.push(Bun.spawn(argv, { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' }));
    }
  } catch {
    stop();
    throw new RipgrepUnavailableError();
  }
  let total = 0;
  let tooLarge = false;
  const giveUp = (): void => {
    tooLarge = true;
    stop();
  };
  const timer = setTimeout(giveUp, PROJECT_FILES_WALK_TIMEOUT_MS);
  try {
    const [main = [], extra = []] = await Promise.all(
      procs.map(async (proc) => {
        const { lines } = await readLines(proc.stdout, undefined, () => {
          if (++total > PROJECT_FILES_MAX_PATHS && !tooLarge) giveUp();
        });
        return lines;
      }),
    );
    if (tooLarge) return null;
    return { main: indexPaths(main), extra: indexPaths(extra) };
  } finally {
    clearTimeout(timer);
    stop();
  }
}

function startProjectWalk(root: string): ProjectFilesEntry {
  const pending: ProjectFilesEntry = { kind: 'pending', walk: walkProjectFiles(root) };
  projectFiles.set(root, pending);
  pending.walk.then(
    (listing) => {
      if (projectFiles.get(root) !== pending) return;
      const expiresAt = Date.now() + PROJECT_FILES_TTL_MS;
      const settled: ProjectFilesEntry =
        listing === null ? { kind: 'tooLarge', expiresAt } : { kind: 'ready', listing, expiresAt };
      projectFiles.set(root, settled);
      setTimeout(() => {
        if (projectFiles.get(root) === settled) projectFiles.delete(root);
      }, PROJECT_FILES_TTL_MS).unref();
    },
    () => {
      if (projectFiles.get(root) === pending) projectFiles.delete(root);
    },
  );
  return pending;
}

// Same subsequence rule as fuzzyPattern, and the same SCAN_LIMIT cut in walk order as readLines.
function filterPaths(indexed: IndexedPaths, needle: string[]): { hits: string[]; truncated: boolean } {
  const hits: string[] = [];
  for (let i = 0; i < indexed.lower.length; i++) {
    const lower = indexed.lower[i] as string;
    let from = 0;
    let c = 0;
    for (; c < needle.length; c++) {
      const at = lower.indexOf(needle[c] as string, from);
      if (at === -1) break;
      from = at + 1;
    }
    if (c < needle.length) continue;
    hits.push(indexed.paths[i] as string);
    if (hits.length >= SCAN_LIMIT) return { hits, truncated: true };
  }
  return { hits, truncated: false };
}

/** rg walks the tree once per filter, plus a second walk of the well-known folders that ignores .gitignore. */
async function listProjectFilesPerQuery(
  root: string,
  needle: string,
  signal: AbortSignal | undefined,
): Promise<{ files: string[]; truncated: boolean }> {
  const filterArgv = needle === '' ? null : ['rg', '--ignore-case', '--regexp', fuzzyPattern(needle)];
  const wellKnown = await existingWellKnownDirs(root);
  const [main, extra] = await Promise.all([
    runRipgrep(root, LIST_ARGV, filterArgv, signal),
    wellKnown.length === 0
      ? { lines: [], truncated: false }
      : runRipgrep(root, [...WELL_KNOWN_LIST_ARGV, '--', ...wellKnown], filterArgv, signal),
  ]);
  return { files: [...new Set([...main.lines, ...extra.lines])], truncated: main.truncated || extra.truncated };
}

/** Files under `root` holding `needle` as a subsequence, filtered from a listing reused per root for PROJECT_FILES_TTL_MS; the caller only ever ranks what comes back. */
export async function listProjectFiles(
  root: string,
  needle: string,
  options: ListOptions = {},
): Promise<{ files: string[]; truncated: boolean }> {
  const { signal } = options;
  if (signal?.aborted) return { files: [], truncated: false };
  let entry = projectFiles.get(root);
  if (entry === undefined || (entry.kind !== 'pending' && entry.expiresAt <= Date.now())) {
    entry = startProjectWalk(root);
  }
  let listing: ProjectListing | null;
  if (entry.kind === 'pending') {
    // The walk is shared with other callers, so an abort only stops this call from waiting on it.
    const aborted = Promise.withResolvers<null>();
    const onAbort = (): void => aborted.resolve(null);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      listing = await Promise.race([entry.walk, aborted.promise]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted) return { files: [], truncated: false };
  } else {
    listing = entry.kind === 'ready' ? entry.listing : null;
  }
  if (listing === null) return listProjectFilesPerQuery(root, needle, signal);
  const chars = [...normalizeMentionQuery(needle)];
  const main = filterPaths(listing.main, chars);
  const extra = filterPaths(listing.extra, chars);
  return { files: [...new Set([...main.hits, ...extra.hits])], truncated: main.truncated || extra.truncated };
}

/** Root-relative folders under `root` whose path holds `query` as a subsequence, with every ancestor of a hit, for the ranking to choose from. */
export async function listMatchingDirs(
  root: string,
  query: string,
  options: ListOptions = {},
): Promise<{ dirs: string[]; truncated: boolean }> {
  const needle = normalizeMentionQuery(query);
  if (needle === '') return { dirs: [], truncated: false };
  const timeout = AbortSignal.timeout(DIR_SEARCH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  // rg lists files only: the match is cut at the slash after the needle's last character, so a hit only in a file name yields nothing.
  const filterArgv = ['rg', '--ignore-case', '--only-matching', '--regexp', `^.*${fuzzyPattern(needle)}[^/]*/`];
  const { lines, truncated } = await runRipgrep(root, DIR_LIST_ARGV, filterArgv, signal);
  const dirs = new Set<string>();
  for (const line of lines) {
    const parts = line.split('/').filter((part) => part !== '');
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  return { dirs: [...dirs], truncated: truncated || timeout.aborted };
}
