import { readFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LSTART_RE = /^\s*[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})\s*$/;

/** The fields of `/proc/<pid>/stat` after the command name; index 0 is field 3. */
function statFields(text: string): string[] | null {
  // Split after the last ')': the command name may hold spaces and parentheses.
  const close = text.lastIndexOf(')');
  return close < 0
    ? null
    : text
        .slice(close + 1)
        .trim()
        .split(' ');
}

async function runPs(args: string[]): Promise<{ stdout: string; exitCode: number }> {
  const proc = Bun.spawn(['ps', ...args], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { stdout, exitCode };
}

// macOS has no /proc; `ps -o lstart=` in the C locale and UTC gives the start as text, read here as epoch seconds.
async function readStarttimeFromPs(pid: number): Promise<number | null> {
  const { stdout, exitCode } = await runPs(['-o', 'lstart=', '-p', String(pid)]);
  // Only "no such pid" (exit 1, no output) means absent; any other failure must not read as a dead holder.
  if (exitCode === 1 && stdout.trim() === '') return null;
  const match = exitCode === 0 ? LSTART_RE.exec(stdout) : null;
  const month = match ? MONTHS.indexOf(match[1] as string) : -1;
  if (!match || month < 0) {
    throw new Error(`arcremote-pid: ps exited ${exitCode} for pid ${pid} with output ${JSON.stringify(stdout)}`);
  }
  const [day, hour, minute, second, year] = match.slice(2).map(Number) as [number, number, number, number, number];
  return Date.UTC(year, month, day, hour, minute, second) / 1000;
}

/** Linux: clock ticks since boot; macOS: epoch seconds. Only compare values this function returned. */
export async function readStarttime(pid: number): Promise<number | null> {
  if (process.platform === 'darwin') return readStarttimeFromPs(pid);
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  const field = statFields(text)?.[22 - 3];
  if (field === undefined || !/^\d+$/.test(field)) return null;
  const ticks = Number(field);
  return Number.isSafeInteger(ticks) ? ticks : null;
}

// A pid alone can belong to an unrelated process after an unclean stop; the start time tells the two apart.
export async function isAlive(pid: number, starttime: number): Promise<boolean> {
  return (await readStarttime(pid)) === starttime;
}

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    // EPERM means the pid exists but belongs to someone else, so ours is gone.
    return (err as NodeJS.ErrnoException).code === 'ESRCH' || (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // Already exited.
  }
}

async function waitGone(pids: readonly number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (pids.every(gone)) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(50);
  }
}

/** Sends SIGTERM to each pid, then SIGKILL to those still running after `graceMs`. */
export async function stopPids(pids: readonly number[], graceMs: number): Promise<void> {
  if (pids.length === 0) return;
  for (const pid of pids) signal(pid, 'SIGTERM');
  if (await waitGone(pids, graceMs)) return;
  for (const pid of pids) if (!gone(pid)) signal(pid, 'SIGKILL');
  await waitGone(pids, graceMs);
}

/** This user's processes, other than this one, whose environment sets `name` to a value `match` accepts. */
export async function findPidsByEnv(name: string, match: (value: string) => boolean): Promise<number[]> {
  const pids: number[] = [];
  const prefix = `${name}=`;
  const accepts = (entry: string) => entry.startsWith(prefix) && match(entry.slice(prefix.length));
  if (process.platform === 'darwin') {
    // `ps -E` shows no environment for Apple platform binaries (/bin/sh, /bin/sleep), so those are missed.
    const { stdout, exitCode } = await runPs(['-E', '-ww', '-U', String(process.getuid?.()), '-o', 'pid=,command=']);
    if (exitCode !== 0) throw new Error(`arcremote-proc: ps -E exited ${exitCode}`);
    for (const line of stdout.split('\n')) {
      const found = /^\s*(\d+)\s+(.*)$/.exec(line);
      const pid = Number(found?.[1]);
      if (found && pid !== process.pid && (found[2] as string).split(/\s+/).some(accepts)) pids.push(pid);
    }
    return pids;
  }
  const uid = process.getuid?.();
  let entries: string[];
  try {
    entries = await readdir('/proc');
  } catch {
    return pids;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      if (uid !== undefined && (await stat(`/proc/${entry}`)).uid !== uid) continue;
      if ((await readFile(`/proc/${entry}/environ`, 'utf8')).split('\0').some(accepts)) pids.push(Number(entry));
    } catch {
      // The process exited or belongs to someone else.
    }
  }
  return pids;
}
