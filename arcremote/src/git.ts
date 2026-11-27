import type { GitBranch, GitDiffResponse, GitLogEntry, GitStatusResponse } from '@arcremote/shared/api';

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
const DIFF_MAX_BYTES = 512 * 1024;

function failure(result: GitRunResult, timeoutMs: number): GitError {
  if (result.spawnFailed)
    return new GitError('git_failed', 'git could not be started (is git installed, and does the folder exist?)');
  if (result.timedOut) return new GitError('git_failed', `git timed out after ${timeoutMs / 1000}s`);
  const line = firstGitLine(result.stderr) || firstGitLine(result.stdout);
  return new GitError('git_failed', line || `git exited with code ${result.exitCode}`);
}

/** Runs git and returns its stdout; a non-zero exit throws `git_failed` with git's first stderr line. */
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

// A clean/smudge filter named in the repository's own config is a program git runs on diff, add and status; a folder of unknown origin must not get to pick one.
async function refuseFilterDrivers(root: string, signal?: AbortSignal): Promise<void> {
  const result = await runGit(['config', '--local', '--includes', '--name-only', '--get-regexp', '^filter\\.'], {
    cwd: root,
    timeoutMs: READ_TIMEOUT_MS,
    signal,
    captureStdout: true,
  });
  if (result.spawnFailed || result.timedOut) throw failure(result, READ_TIMEOUT_MS);
  const name = result.stdout.split('\n')[0]?.trim();
  if (name) {
    throw new GitError(
      'git_failed',
      `This repository configures a filter program (${name}). Review and commit it from a terminal instead.`,
    );
  }
}

// Fields before the path in a porcelain v2 record, by record type.
const STATUS_PATH_FIELD = { '1': 8, '2': 9, u: 10 } as const;

export async function gitStatus(cwd: string, signal?: AbortSignal): Promise<GitStatusResponse> {
  const root = await repoRoot(cwd, signal);
  await refuseFilterDrivers(root, signal);
  const out = await gitOut(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], {
    cwd: root,
    signal,
  });
  const status: GitStatusResponse = { branch: '', upstream: null, ahead: 0, behind: 0, files: [] };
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

export async function gitDiff(
  cwd: string,
  opts: { path: string; staged: boolean },
  signal?: AbortSignal,
): Promise<GitDiffResponse> {
  const root = await repoRoot(cwd, signal);
  await refuseFilterDrivers(root, signal);
  const args = [
    LITERAL,
    'diff',
    '--histogram',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    ...(opts.staged ? ['--cached'] : []),
    '--',
    opts.path,
  ];
  const result = await runGit(args, {
    cwd: root,
    timeoutMs: READ_TIMEOUT_MS,
    signal,
    captureStdout: true,
    maxStdoutBytes: DIFF_MAX_BYTES,
  });
  if (result.stdoutTruncated) {
    // Cut at a line end so the client never renders half a diff line.
    const end = result.stdout.lastIndexOf('\n');
    return { patch: end === -1 ? result.stdout : result.stdout.slice(0, end + 1), truncated: true };
  }
  if (result.spawnFailed || result.timedOut || result.exitCode !== 0) {
    throw failure(result, READ_TIMEOUT_MS);
  }
  return { patch: result.stdout, truncated: false };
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

export async function gitBranches(cwd: string, signal?: AbortSignal): Promise<GitBranch[]> {
  const root = await repoRoot(cwd, signal);
  const out = await gitOut(['for-each-ref', '--format=%(HEAD)%(refname:short)', 'refs/heads'], { cwd: root, signal });
  return out
    .split('\n')
    .filter((line) => line.length > 1)
    .map((line) => ({ name: line.slice(1), current: line[0] === '*' }));
}

/** Stages `paths` and commits the index; a failure throws `git_failed` with git's first output line. */
export async function gitCommit(cwd: string, message: string, paths: string[]): Promise<{ hash: string }> {
  const root = await repoRoot(cwd);
  await refuseFilterDrivers(root);
  await gitOut([LITERAL, 'add', '--', ...paths], { cwd: root, timeoutMs: COMMIT_TIMEOUT_MS });
  // A staged rename is listed under its new path only; committing that path alone would leave the old path's deletion staged.
  const renames = (
    await gitOut(['diff', '--cached', '--name-status', '-z', '-M', '--diff-filter=R'], { cwd: root })
  ).split('\0');
  const chosen = new Set(paths);
  for (let i = 0; i + 2 < renames.length; i += 3) {
    if (chosen.has(renames[i + 2] as string)) chosen.add(renames[i + 1] as string);
  }
  // The pathspec limits the commit to the chosen files even when others are already staged; signing is off because `gpg.program` is repository-controlled.
  await gitOut([LITERAL, 'commit', '--no-gpg-sign', '-m', message, '--', ...chosen], {
    cwd: root,
    timeoutMs: COMMIT_TIMEOUT_MS,
  });
  const hash = await gitOut(['rev-parse', 'HEAD'], { cwd: root });
  return { hash: hash.trim() };
}
