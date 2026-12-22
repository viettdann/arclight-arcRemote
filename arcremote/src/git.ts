import type {
  GitBranch,
  GitCommitDetailResponse,
  GitDiffResponse,
  GitInitResponse,
  GitLogEntry,
  GitPushMode,
  GitRemoteResponse,
  GitStatusResponse,
} from '@arcremote/shared/api';

// An empty GIT_ASKPASS also suppresses core.askPass and SSH_ASKPASS; GIT_TERMINAL_PROMPT=0 alone still lets git open a GUI dialog.
const NO_PROMPT_GIT_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  SSH_ASKPASS_REQUIRE: 'never',
} as const;

// Empty resets the helper list, so a GUI credential helper from the global config can never block the spawn.
export const NO_PROMPT_GIT_ARGS = ['-c', 'credential.helper='] as const;

// Only these keys pass from the process env to git, so the server key never reaches a process a repo config can steer.
const INHERITED_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_SSH_COMMAND',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'SSH_AUTH_SOCK',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
] as const;

// Applied last on every git spawn: an empty GIT_PROXY_COMMAND beats a repo-local core.gitProxy, which `-c` cannot.
export const NO_EXEC_GIT_ENV = {
  GIT_PROXY_COMMAND: '',
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
  GIT_PAGER: 'cat',
} as const;

/** Child env for every git spawn: an allowlist of the process env with prompting closed off; `extra` cannot reopen a prompt. */
export function gitChildEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of INHERITED_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, extra, NO_PROMPT_GIT_ENV);
  // ssh reads a passphrase or host-key answer from /dev/tty, which `stdin: 'ignore'` leaves open; a set GIT_SSH_COMMAND wins.
  env.GIT_SSH_COMMAND ||= 'ssh -o BatchMode=yes';
  return env;
}

export const FIXED_GUARD_ARGS: readonly string[] = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'submodule.recurse=false',
  '-c',
  'fetch.recurseSubmodules=false',
  '-c',
  'push.recurseSubmodules=no',
  '-c',
  'log.showSignature=false',
  '-c',
  'protocol.file.allow=never',
];

// How long a pipe may stay open after git exited before the read is abandoned; only a process outliving git holds it that long.
const DRAIN_GRACE_MS = 1_000;

export interface RunGitOptions {
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Default false sends stdout to /dev/null so large output can't fill the OS pipe buffer and stall `proc.exited`. */
  captureStdout?: boolean;
  /** Stops git once stdout passes this many bytes; the result then has `stdoutTruncated` set. */
  maxStdoutBytes?: number;
}

export interface GitRunResult {
  /** Process exit code, or -1 when the spawn itself failed. */
  exitCode: number;
  /** Drained stdout, or '' when `captureStdout` is false / the spawn failed. */
  stdout: string;
  /** Drained stderr, or '' when the spawn failed. */
  stderr: string;
  timedOut: boolean;
  spawnFailed: boolean;
  stdoutTruncated: boolean;
}

interface Drain {
  /** Resolves when the stream reaches EOF, is cancelled, or errors. Never rejects. */
  done: Promise<void>;
  /** Text accumulated so far; readable before `done` settles. */
  text: () => string;
  cancel: () => void;
}

// Like `Response.text()`, but stays readable when the read is abandoned and stops accumulating at `maxBytes`.
function drainStream(stream: ReadableStream<Uint8Array>, maxBytes = Infinity, onLimit?: () => void): Drain {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let full = '';
  let bytes = 0;
  const done = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const room = maxBytes - bytes;
        if (value.byteLength > room) {
          full += decoder.decode(value.subarray(0, Math.max(0, room)), { stream: true });
          bytes = maxBytes;
          onLimit?.();
          reader.cancel().catch(() => {});
          return;
        }
        bytes += value.byteLength;
        full += decoder.decode(value, { stream: true });
      }
      full += decoder.decode();
    } catch {
      // A cancelled or errored pipe still yields whatever `full` already holds.
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    done,
    text: () => full,
    cancel: () => {
      reader.cancel().catch(() => {});
    },
  };
}

/** Drains stderr/stdout concurrently with `proc.exited` so a full OS pipe buffer can never deadlock the child. */
export async function runGit(args: string[], opts: RunGitOptions): Promise<GitRunResult> {
  const captureStdout = opts.captureStdout ?? false;
  const failed = { stdout: '', stderr: '', timedOut: false, stdoutTruncated: false };
  if (opts.signal?.aborted) return { ...failed, exitCode: -1, spawnFailed: false };

  let proc: Bun.Subprocess<'ignore', 'pipe' | 'ignore', 'pipe'>;
  try {
    proc = Bun.spawn({
      cmd: ['git', ...NO_PROMPT_GIT_ARGS, ...FIXED_GUARD_ARGS, ...args],
      cwd: opts.cwd,
      env: { ...gitChildEnv(), ...NO_EXEC_GIT_ENV },
      stdin: 'ignore',
      stdout: captureStdout ? 'pipe' : 'ignore',
      stderr: 'pipe',
      // setsid: one process group to signal, and no controlling terminal for ssh to read a passphrase from.
      detached: true,
    });
  } catch {
    return { ...failed, exitCode: -1, spawnFailed: true };
  }

  // The negative pid reaches the session git leads, so a transport or helper it spawned dies with it instead of holding our pipes.
  const killTree = (signal: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid, signal);
    } catch {
      try {
        proc.kill(signal);
      } catch {}
    }
  };

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree('SIGTERM');
  }, opts.timeoutMs);
  const onAbort = () => killTree('SIGTERM');
  opts.signal?.addEventListener('abort', onAbort);

  let stdoutTruncated = false;
  const stdoutDrain = captureStdout
    ? drainStream(proc.stdout as ReadableStream<Uint8Array>, opts.maxStdoutBytes, () => {
        stdoutTruncated = true;
        killTree('SIGTERM');
      })
    : null;
  const stderrDrain = drainStream(proc.stderr);

  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const exitCode = await proc.exited;
    // Returning must not wait on EOF: a grandchild holding the write end keeps the read pending, so after the grace it is killed.
    const drained = Promise.all([stdoutDrain?.done, stderrDrain.done]).then(() => 'drained');
    const grace = new Promise<'grace'>((resolve) => {
      graceTimer = setTimeout(() => resolve('grace'), DRAIN_GRACE_MS);
    });
    if ((await Promise.race([drained, grace])) === 'grace') {
      killTree('SIGKILL');
      stdoutDrain?.cancel();
      stderrDrain.cancel();
    }
    return {
      exitCode,
      stdout: stdoutDrain?.text() ?? '',
      stderr: stderrDrain.text(),
      timedOut,
      spawnFailed: false,
      stdoutTruncated,
    };
  } finally {
    clearTimeout(timer);
    clearTimeout(graceTimer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** First non-empty line of git output, clamped so a long transcript stays toast-sized. */
function firstGitLine(text: string, max = 200): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed.length > max ? `${trimmed.slice(0, max - 3)}…` : trimmed;
  }
  return '';
}

export class GitError extends Error {
  readonly code: 'not_a_repository' | 'git_failed';

  constructor(code: 'not_a_repository' | 'git_failed', message: string) {
    super(message);
    this.name = 'GitError';
    this.code = code;
  }
}

const READ_TIMEOUT_MS = 15_000;
const COMMIT_TIMEOUT_MS = 60_000;
const REMOTE_TIMEOUT_MS = 120_000;
const DIFF_MAX_BYTES = 512 * 1024;

// A rejected push opens with `To <url>` and a pull that hit a conflict with `From <url>`; the reason is on a later line, for a conflict on stdout.
function gitFailureLine(result: GitRunResult): string {
  const lines = [...result.stderr.split('\n'), ...result.stdout.split('\n')];
  const reason = lines.find((line) => /^(fatal|error): |^ ! |^CONFLICT /.test(line));
  return firstGitLine(reason ?? '') || firstGitLine(result.stderr) || firstGitLine(result.stdout);
}

function failure(result: GitRunResult, timeoutMs: number): GitError {
  if (result.spawnFailed)
    return new GitError('git_failed', 'git could not be started (is git installed, and does the folder exist?)');
  if (result.timedOut) return new GitError('git_failed', `git timed out after ${timeoutMs / 1000}s`);
  return new GitError('git_failed', gitFailureLine(result) || `git exited with code ${result.exitCode}`);
}

/** Runs git and returns its stdout; a non-zero exit throws `git_failed` with the line of git's output that names the reason. */
async function gitOut(
  args: string[],
  opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? READ_TIMEOUT_MS;
  const result = await runGit(args, { cwd: opts.cwd, timeoutMs, signal: opts.signal, captureStdout: true });
  if (result.spawnFailed || result.timedOut || result.exitCode !== 0) {
    throw failure(result, timeoutMs);
  }
  return result.stdout;
}

// Judged by exit code, not by stderr text: LANG and LC_ALL pass through the env allowlist and translate git's messages.
async function repoRoot(cwd: string, signal?: AbortSignal): Promise<string> {
  const result = await runGit(['rev-parse', '--show-toplevel'], {
    cwd,
    timeoutMs: READ_TIMEOUT_MS,
    signal,
    captureStdout: true,
  });
  if (result.spawnFailed || result.timedOut) throw failure(result, READ_TIMEOUT_MS);
  // A cancelled probe says nothing about the folder.
  if (signal?.aborted) throw new GitError('git_failed', 'git was cancelled');
  const root = result.stdout.replace(/\r?\n$/, '');
  if (result.exitCode !== 0 || root === '') {
    throw new GitError('not_a_repository', firstGitLine(result.stderr) || 'This folder is not a git repository.');
  }
  return root;
}

// Every command runs from the work tree root with literal pathspecs, so status paths can be passed back to diff and commit as they are.
const LITERAL = '--literal-pathspecs';

const MERGE_DRIVER_DEFAULT = 'git merge-file --marker-size=%L %A %O %B';

/** The value that stops a config key from naming a program git runs, or null when the key cannot name one. */
function execKeyDefault(section: string, subsection: string | null, variable: string): string | null {
  const sub = subsection?.toLowerCase() ?? null;
  switch (section) {
    case 'diff':
      if (sub === null) return variable === 'external' ? 'true' : null;
      if (variable === 'command') return 'true';
      return variable === 'textconv' ? 'cat' : null;
    case 'merge':
      return sub !== null && variable === 'driver' ? MERGE_DRIVER_DEFAULT : null;
    case 'gpg':
      if (variable === 'program') {
        if (sub === null || sub === 'openpgp') return 'gpg';
        if (sub === 'x509') return 'gpgsm';
        return sub === 'ssh' ? 'ssh-keygen' : null;
      }
      return sub === 'ssh' && variable === 'defaultkeycommand' ? '' : null;
    case 'core':
      if (sub !== null) return null;
      if (variable === 'alternaterefscommand') return 'true';
      return variable === 'sshcommand' ? 'ssh' : null;
    case 'remote':
      if (sub === null) return null;
      if (variable === 'uploadpack') return 'git-upload-pack';
      return variable === 'receivepack' ? 'git-receive-pack' : null;
    case 'submodule':
      return sub !== null && variable === 'update' ? 'checkout' : null;
    default:
      return null;
  }
}

interface Repo {
  root: string;
  /** `-c` overrides that keep every program named in the repository's own config from running. */
  guard: string[];
  /** `-c` arguments that put back the machine's own credential helpers, for commands that talk to a remote. */
  credentials: string[];
  originUrl: string | null;
}

// The repository's own config can name programs git runs (filters, merge drivers, transports); a folder of unknown origin must not get to pick one.
async function openRepo(cwd: string, signal?: AbortSignal): Promise<Repo> {
  const root = await repoRoot(cwd, signal);
  const out = await gitOut(['config', '--list', '--show-scope', '-z'], { cwd: root, signal });
  const repo: Repo = { root, guard: [], credentials: [], originUrl: null };
  const trusted = new Map<string, string>();
  const untrusted = new Set<string>();
  // Records are `<scope>\0<key>\n<value>\0`; a key with no value has no newline.
  const parts = out.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i] as string;
    const record = parts[i + 1] as string;
    const newline = record.indexOf('\n');
    const key = newline === -1 ? record : record.slice(0, newline);
    const value = newline === -1 ? 'true' : record.slice(newline + 1);
    if (key === 'remote.origin.url') repo.originUrl = value;
    if (scope === 'local' || scope === 'worktree') untrusted.add(key);
    else trusted.set(key, value);
    // `-c` splits at the first `=`, so a helper scoped to a URL that holds one cannot be passed on.
    if ((scope === 'system' || scope === 'global') && /^credential\.(.*\.)?helper$/.test(key) && !key.includes('=')) {
      repo.credentials.push('-c', `${key}=${value}`);
    }
  }
  for (const key of untrusted) {
    const first = key.indexOf('.');
    const last = key.lastIndexOf('.');
    const section = key.slice(0, first);
    const subsection = first === last ? null : key.slice(first + 1, last);
    const variable = key.slice(last + 1);
    // Replacing a filter with nothing would diff and commit the wrong bytes, and a vcs helper has no safe value.
    if ((section === 'filter' && subsection !== null) || (section === 'remote' && variable === 'vcs')) {
      throw new GitError(
        'git_failed',
        `This repository configures a program for git to run (${key}). Review and use it from a terminal instead.`,
      );
    }
    const fallback = execKeyDefault(section, subsection, variable);
    if (fallback === null) continue;
    if (key.includes('=') || key.includes('\n')) {
      throw new GitError('git_failed', `This repository has a config key git cannot override (${key}).`);
    }
    repo.guard.push('-c', `${key}=${trusted.get(key) ?? fallback}`);
  }
  return repo;
}

// Fields before the path in a porcelain v2 record, by record type.
const STATUS_PATH_FIELD = { '1': 8, '2': 9, u: 10 } as const;

export async function gitStatus(cwd: string, signal?: AbortSignal): Promise<GitStatusResponse> {
  const repo = await openRepo(cwd, signal);
  const [out, prefix] = await Promise.all([
    gitOut([...repo.guard, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], {
      cwd: repo.root,
      signal,
    }),
    gitOut(['rev-parse', '--show-prefix'], { cwd, signal }),
  ]);
  const status: GitStatusResponse = {
    branch: '',
    upstream: null,
    ahead: 0,
    behind: 0,
    remoteUrl: repo.originUrl,
    prefix: prefix.replace(/\r?\n$/, ''),
    files: [],
  };
  const records = out.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i] as string;
    const kind = record[0];
    if (record.startsWith('# branch.head ')) status.branch = record.slice('# branch.head '.length);
    else if (record.startsWith('# branch.upstream ')) status.upstream = record.slice('# branch.upstream '.length);
    else if (record.startsWith('# branch.ab ')) {
      const ab = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
      if (ab) {
        status.ahead = Number(ab[1]);
        status.behind = Number(ab[2]);
      }
    } else if (record.startsWith('? ')) {
      status.files.push({ path: record.slice(2), index: '?', worktree: '?' });
    } else if ((kind === '1' || kind === '2' || kind === 'u') && record[1] === ' ') {
      const parts = record.split(' ');
      const xy = parts[1] ?? '..';
      const path = parts.slice(STATUS_PATH_FIELD[kind]).join(' ');
      status.files.push({ path, index: xy[0] ?? '.', worktree: xy[1] ?? '.' });
      // With -z a rename or copy is followed by its original path as a record of its own.
      if (kind === '2') i++;
    }
  }
  return status;
}

/** Runs a diff and stops it at the size cap; a cut patch ends on a line end so the client never renders half a diff line. */
async function gitPatch(args: string[], root: string, signal?: AbortSignal): Promise<GitDiffResponse> {
  const result = await runGit(args, {
    cwd: root,
    timeoutMs: READ_TIMEOUT_MS,
    signal,
    captureStdout: true,
    maxStdoutBytes: DIFF_MAX_BYTES,
  });
  if (result.stdoutTruncated) {
    const end = result.stdout.lastIndexOf('\n');
    return { patch: end === -1 ? result.stdout : result.stdout.slice(0, end + 1), truncated: true };
  }
  if (result.spawnFailed || result.timedOut || result.exitCode !== 0) {
    throw failure(result, READ_TIMEOUT_MS);
  }
  return { patch: result.stdout, truncated: false };
}

const PATCH_ARGS = ['--histogram', '--no-color', '--no-ext-diff', '--no-textconv'] as const;

export async function gitDiff(
  cwd: string,
  opts: { path: string; staged: boolean },
  signal?: AbortSignal,
): Promise<GitDiffResponse> {
  const repo = await openRepo(cwd, signal);
  return gitPatch(
    [...repo.guard, LITERAL, 'diff', ...PATCH_ARGS, ...(opts.staged ? ['--cached'] : []), '--', opts.path],
    repo.root,
    signal,
  );
}

async function hasCommits(root: string, signal?: AbortSignal): Promise<boolean> {
  const result = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], {
    cwd: root,
    timeoutMs: READ_TIMEOUT_MS,
    signal,
  });
  return result.exitCode === 0;
}

export async function gitLog(cwd: string, limit: number, signal?: AbortSignal): Promise<GitLogEntry[]> {
  const root = await repoRoot(cwd, signal);
  // `git log` fails on a branch with no commits, which is an empty history and not an error.
  if (!(await hasCommits(root, signal))) return [];
  const out = await gitOut(['log', `--max-count=${limit}`, '--format=%H%x1f%s%x1f%an%x1f%aI%x1e'], {
    cwd: root,
    signal,
  });
  const entries: GitLogEntry[] = [];
  for (const record of out.split('\x1e')) {
    const [hash, subject, author, date] = record.replace(/^\n/, '').split('\x1f');
    if (hash && subject !== undefined && author !== undefined && date !== undefined) {
      entries.push({ hash, subject, author, date });
    }
  }
  return entries;
}

/** The whole message of the last commit, to fill the box when amending; null when there is no commit. */
export async function gitHeadMessage(cwd: string, signal?: AbortSignal): Promise<string | null> {
  const root = await repoRoot(cwd, signal);
  if (!(await hasCommits(root, signal))) return null;
  return (await gitOut(['log', '-1', '--format=%B'], { cwd: root, signal })).trim();
}

type LineCounts = { additions: number; deletions: number; binary: boolean };

/** Line counts by new path from `--numstat -z`; a binary file counts `-` and a rename record leaves its path empty, then gives the old and new paths. */
function parseNumstat(out: string): Map<string, LineCounts> {
  const counts = new Map<string, LineCounts>();
  const tokens = out.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(tokens[i] as string);
    if (!match) continue;
    const [, added = '', deleted = '', inline = ''] = match;
    let path = inline;
    if (path === '') {
      path = tokens[i + 2] ?? '';
      i += 2;
    }
    const binary = added === '-' || deleted === '-';
    counts.set(path, { additions: binary ? 0 : Number(added), deletions: binary ? 0 : Number(deleted), binary });
  }
  return counts;
}

/** A commit with its patch against the first parent, so a merge shows what it brought in. */
export async function gitCommitDetail(
  cwd: string,
  hash: string,
  signal?: AbortSignal,
): Promise<GitCommitDetailResponse> {
  if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw new GitError('git_failed', 'git commit hash is not valid.');
  const root = await repoRoot(cwd, signal);
  // The message is the last field so its newlines cannot shift the fields before it.
  const meta = (
    await gitOut(['show', '-s', '--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%B', `${hash}^{commit}`], {
      cwd: root,
      signal,
    })
  ).split('\0');
  const [full = hash, parentField = '', author = '', email = '', date = ''] = meta;
  const parents = parentField.trim() === '' ? [] : parentField.trim().split(/\s+/);
  // The one-commit form prints nothing for a merge; `--root` covers a commit with no parent.
  const range = parents[0] ? [parents[0], full] : ['--root', full];
  const [names, numstat, diff] = await Promise.all([
    gitOut(['diff-tree', '--no-commit-id', '-r', '-M', '--name-status', '-z', ...range], { cwd: root, signal }),
    gitOut(['diff-tree', '--no-commit-id', '-r', '-M', '--numstat', '-z', ...range], { cwd: root, signal }),
    gitPatch(['diff-tree', '--no-commit-id', '-r', '-M', '-p', ...PATCH_ARGS, ...range], root, signal),
  ]);
  const counts = parseNumstat(numstat);
  const files: GitCommitDetailResponse['files'] = [];
  const tokens = names.split('\0');
  for (let i = 0; i + 1 < tokens.length; ) {
    const status = (tokens[i] as string)[0] ?? 'M';
    // A rename or copy record carries the old path, then the new one.
    const renamed = status === 'R' || status === 'C';
    const path = (renamed ? tokens[i + 2] : tokens[i + 1]) ?? '';
    const count = counts.get(path) ?? { additions: 0, deletions: 0, binary: false };
    files.push(renamed ? { status, path, origPath: tokens[i + 1], ...count } : { status, path, ...count });
    i += renamed ? 3 : 2;
  }
  return { hash: full, parents, author, email, date, message: meta.slice(5).join('\0').trim(), files, ...diff };
}

/** Local branches, then each remote branch that has no local one of the same name; checking one of those out creates it. */
export async function gitBranches(cwd: string, signal?: AbortSignal): Promise<GitBranch[]> {
  const root = await repoRoot(cwd, signal);
  const out = await gitOut(
    ['for-each-ref', '--format=%(HEAD)%(refname)%00%(refname:lstrip=3)', 'refs/heads', 'refs/remotes'],
    { cwd: root, signal },
  );
  const branches: GitBranch[] = [];
  const names = new Set<string>();
  for (const line of out.split('\n')) {
    const [ref = '', remoteName = ''] = line.slice(1).split('\0');
    const remote = ref.startsWith('refs/remotes/');
    const name = remote ? remoteName : ref.slice('refs/heads/'.length);
    // `refs/remotes/origin/HEAD` only points at the remote's default branch.
    if (name === '' || (remote && name === 'HEAD') || names.has(name)) continue;
    names.add(name);
    branches.push({ name, current: line[0] === '*', remote });
  }
  return branches;
}

// A staged rename is listed under its new path only; acting on that path alone would leave the old path's deletion staged.
async function withRenameSources(root: string, paths: string[]): Promise<string[]> {
  const renames = (
    await gitOut(['diff', '--cached', '--name-status', '-z', '-M', '--diff-filter=R'], { cwd: root })
  ).split('\0');
  const chosen = new Set(paths);
  for (let i = 0; i + 2 < renames.length; i += 3) {
    if (chosen.has(renames[i + 2] as string)) chosen.add(renames[i + 1] as string);
  }
  return [...chosen];
}

/** Commits the index as it is when `paths` is undefined; otherwise stages `paths` and commits them alone. With `amend` it rewrites the last commit instead. A failure throws `git_failed` with the line of git's output that names the reason. */
export async function gitCommit(
  cwd: string,
  message: string,
  paths: string[] | undefined,
  amend = false,
): Promise<{ hash: string }> {
  const repo = await openRepo(cwd);
  if (paths !== undefined && paths.length > 0) {
    await gitOut([...repo.guard, LITERAL, 'add', '--', ...paths], { cwd: repo.root, timeoutMs: COMMIT_TIMEOUT_MS });
  }
  // git refuses a commit of chosen paths while a merge is open, so the commit that concludes one takes the whole index.
  const merging =
    (await runGit(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: repo.root, timeoutMs: READ_TIMEOUT_MS }))
      .exitCode === 0;
  const chosen = paths !== undefined && paths.length > 0 && !merging ? await withRenameSources(repo.root, paths) : [];
  // `--only` limits the commit to the chosen files even when others are already staged; signing is off because `gpg.program` is repository-controlled.
  await gitOut(
    [
      ...repo.guard,
      LITERAL,
      'commit',
      '--no-gpg-sign',
      ...(amend ? ['--amend'] : []),
      '-m',
      message,
      ...(merging || paths === undefined ? [] : ['--only', '--', ...chosen]),
    ],
    { cwd: repo.root, timeoutMs: COMMIT_TIMEOUT_MS },
  );
  const hash = await gitOut(['rev-parse', 'HEAD'], { cwd: repo.root });
  return { hash: hash.trim() };
}

export async function gitStage(cwd: string, paths: string[]): Promise<void> {
  const repo = await openRepo(cwd);
  await gitOut([...repo.guard, LITERAL, 'add', '--', ...paths], { cwd: repo.root, timeoutMs: COMMIT_TIMEOUT_MS });
}

export async function gitUnstage(cwd: string, paths: string[]): Promise<void> {
  const repo = await openRepo(cwd);
  const chosen = await withRenameSources(repo.root, paths);
  // Before the first commit there is no HEAD to reset to; dropping the paths from the index is the same thing.
  const args = (await hasCommits(repo.root))
    ? ['reset', '--quiet', 'HEAD', '--', ...chosen]
    : ['rm', '--cached', '--quiet', '-r', '--', ...chosen];
  await gitOut([...repo.guard, LITERAL, ...args], { cwd: repo.root, timeoutMs: COMMIT_TIMEOUT_MS });
}

// Chars that would make a token a glob, a refspec, or a URL instead of a plain branch name.
const REF_FORBIDDEN_CHARS = '`~^?*[\\';

// A branch token: no leading `-` (would be a flag) or `/`, no `..`, no `:` (refspec/URL), and no control, space, or glob char.
export function isRefToken(token: string): boolean {
  if (token.length === 0) return false;
  if (token.startsWith('-') || token.startsWith('/')) return false;
  if (token.includes('..') || token.includes(':')) return false;
  for (const ch of token) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return false;
    if (REF_FORBIDDEN_CHARS.includes(ch)) return false;
  }
  return true;
}

export async function gitCheckout(cwd: string, branch: string): Promise<void> {
  if (!isRefToken(branch)) throw new GitError('git_failed', 'git branch name is not valid.');
  const repo = await openRepo(cwd);
  await gitOut([...repo.guard, 'checkout', '--quiet', branch], { cwd: repo.root, timeoutMs: COMMIT_TIMEOUT_MS });
}

/** Runs a command that talks to a remote, with the machine's credential helpers put back; returns the first line git printed. */
async function gitRemote(repo: Repo, args: string[]): Promise<GitRemoteResponse> {
  const result = await runGit([...repo.credentials, ...repo.guard, ...args], {
    cwd: repo.root,
    timeoutMs: REMOTE_TIMEOUT_MS,
    captureStdout: true,
  });
  if (result.spawnFailed || result.timedOut || result.exitCode !== 0) {
    const error = failure(result, REMOTE_TIMEOUT_MS);
    // git may not prompt here, so a remote that wants a login fails with one of these.
    if (/could not read (Username|Password)|Authentication failed|Permission denied \(publickey/i.test(result.stderr)) {
      throw new GitError(
        'git_failed',
        `git remote sign-in failed: ${error.message} Set up a credential helper or an SSH agent key on the machine.`,
      );
    }
    throw error;
  }
  return { output: firstGitLine(result.stdout) };
}

/** `--tags` adds every tag to the configured refspec, and overrides a `tagOpt=--no-tags` left by a shallow clone. */
export async function gitFetch(cwd: string): Promise<GitRemoteResponse> {
  return gitRemote(await openRepo(cwd), ['fetch', '--tags']);
}

/** Signing is off because a merge or rebase would run the repository-controlled `gpg.program`. */
export async function gitPull(cwd: string, rebase: boolean): Promise<GitRemoteResponse> {
  return gitRemote(await openRepo(cwd), ['pull', '--no-gpg-sign', ...(rebase ? ['--rebase'] : [])]);
}

// `HEAD` (not a branch name) sets tracking; `--force-if-includes` pairs with `--force-with-lease` so a background fetch can't refresh the lease and clobber unseen work.
// `--follow-tags`, not `--tags`: a tag deleted on the remote would come back, since `gitFetch` never prunes local tags.
const PUSH_ARGS: Record<GitPushMode, string[]> = {
  normal: ['push', '--follow-tags'],
  'set-upstream': ['push', '--follow-tags', '-u', 'origin', 'HEAD'],
  'force-with-lease': ['push', '--follow-tags', '--force-with-lease', '--force-if-includes'],
  'force-with-lease-no-includes': ['push', '--follow-tags', '--force-with-lease'],
  force: ['push', '--follow-tags', '--force'],
};

export async function gitPush(cwd: string, mode: GitPushMode): Promise<GitRemoteResponse> {
  return gitRemote(await openRepo(cwd), PUSH_ARGS[mode]);
}

// Adds first and only repoints on failure: probing for an existing origin would still race whatever else runs in the same repository.
async function setOrigin(root: string, url: string): Promise<void> {
  const add = await runGit(['remote', 'add', 'origin', url], { cwd: root, timeoutMs: READ_TIMEOUT_MS });
  if (add.spawnFailed || add.timedOut) throw failure(add, READ_TIMEOUT_MS);
  if (add.exitCode !== 0) await gitOut(['remote', 'set-url', 'origin', url], { cwd: root });
}

/** `git init` when the folder is in no repository yet, then `origin`; skipping the init is what makes a second run safe. */
export async function gitInit(cwd: string, opts: { branch?: string; remoteUrl?: string }): Promise<GitInitResponse> {
  if (opts.branch !== undefined && !isRefToken(opts.branch)) {
    throw new GitError('git_failed', 'git branch name is not valid.');
  }
  // A leading `-` would be read as a flag, and a space or control char is never part of a remote URL.
  if (opts.remoteUrl !== undefined && !/^[^-\s\p{Cc}][^\s\p{Cc}]*$/u.test(opts.remoteUrl)) {
    throw new GitError('git_failed', 'git remote URL is not valid.');
  }
  let root: string;
  let initialized = false;
  try {
    root = await repoRoot(cwd);
  } catch (error) {
    if (!(error instanceof GitError) || error.code !== 'not_a_repository') throw error;
    await gitOut(['init', '--quiet', ...(opts.branch ? ['-b', opts.branch] : [])], { cwd });
    root = cwd;
    initialized = true;
  }
  if (opts.remoteUrl !== undefined) await setOrigin(root, opts.remoteUrl);
  return { initialized };
}
