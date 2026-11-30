import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { UpdateResponse } from '@arcremote/shared/api';
import { createApp } from './app';
import { type ClaudeManifest, ensureClaudeBin, sdkClaudeCodeVersion } from './claude-bin';
import { loadConfig } from './config';
import { getOrCreateMachineId, openDb } from './db';
import { EMBEDDED_CLAUDE_MANIFEST, EMBEDDED_INSTALL_SCRIPT, embeddedText, syncInstallScript } from './embedded';
import { SessionManager, USAGE_TTL_MS } from './session/session-manager';
import { TunnelClient } from './tunnel-client';
import { applyUpdate, markArcremoteHealthy } from './update';
import { arcremoteIsRelease, arcremoteTarget, arcremoteVersion } from './version';

const CLOSE_IDLE_EVERY_MS = 60_000;
// Long enough for the update response to cross the tunnel before the process exits and the service restarts it.
const EXIT_AFTER_UPDATE_MS = 500;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LSTART_RE = /^\s*[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})\s*$/;

// macOS has no /proc; `ps -o lstart=` in the C locale and UTC gives the start as text, read here as epoch seconds.
async function readStarttimeFromPs(pid: number): Promise<number | null> {
  const proc = Bun.spawn(['ps', '-o', 'lstart=', '-p', String(pid)], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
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
async function readStarttime(pid: number): Promise<number | null> {
  if (process.platform === 'darwin') return readStarttimeFromPs(pid);
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  // Split after the last ')': the command name may hold spaces and parentheses. Index 0 is field 3, the start is 22.
  const close = stat.lastIndexOf(')');
  const field =
    close < 0
      ? undefined
      : stat
          .slice(close + 1)
          .trim()
          .split(' ')[22 - 3];
  if (field === undefined || !/^\d+$/.test(field)) return null;
  const ticks = Number(field);
  return Number.isSafeInteger(ticks) ? ticks : null;
}

// A pid alone can belong to an unrelated process after an unclean stop; the start time tells the two apart.
async function isAlive(pid: number, starttime: number): Promise<boolean> {
  return (await readStarttime(pid)) === starttime;
}

function readPidFile(path: string): { pid: number; starttime: number } | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const match = /^(\d+)\s+(\d+)\s*$/.exec(text);
  return match ? { pid: Number(match[1]), starttime: Number(match[2]) } : null;
}

async function start(): Promise<void> {
  const config = loadConfig();
  console.log(
    `arcremote: ${arcremoteVersion} ${arcremoteTarget} pid ${process.pid} bun ${Bun.version}${config.supervised ? '; supervised' : ''}`,
  );
  mkdirSync(config.dataDir, { recursive: true });

  const previous = readPidFile(config.pidPath);
  if (previous && previous.pid !== process.pid && (await isAlive(previous.pid, previous.starttime))) {
    console.error(
      `arcremote: another arcremote (pid ${previous.pid}) is already running on ${config.dataDir}; refusing to start`,
    );
    process.exit(1);
  }
  const ownStart = await readStarttime(process.pid);
  writeFileSync(config.pidPath, `${process.pid} ${ownStart ?? 0}\n`);
  const removePidFile = (): void => {
    if (readPidFile(config.pidPath)?.pid === process.pid) rmSync(config.pidPath, { force: true });
  };

  if (config.supervised) {
    try {
      if (await syncInstallScript(process.execPath)) {
        console.log(`arcremote: updated ${join(dirname(process.execPath), 'install.sh')} to match this binary`);
      }
    } catch (error) {
      console.warn(`arcremote: could not sync install.sh: ${describe(error)}`);
    }
  }

  let claudeBin: string | undefined;
  let machineId: string;
  let db: ReturnType<typeof openDb>;
  try {
    // Only a release binary embeds the manifest; a source run lets the SDK find Claude Code itself.
    const manifest = await embeddedText(EMBEDDED_CLAUDE_MANIFEST);
    claudeBin =
      config.claudeBin ??
      (manifest === null ? undefined : await ensureClaudeBin(config.dataDir, JSON.parse(manifest) as ClaudeManifest));
    db = openDb(config.dbPath);
    machineId = getOrCreateMachineId(db, config.machineId);
  } catch (error) {
    console.error(`arcremote: start failed: ${describe(error)}`);
    removePidFile();
    process.exit(1);
  }

  const manager = new SessionManager({
    db,
    claudeBin,
    clientApp: `arcremote/${arcremoteVersion}`,
    log: (line) => console.log(line),
  });

  let updating = false;
  const update = async (): Promise<UpdateResponse> => {
    if (!config.supervised || !arcremoteIsRelease) {
      return {
        code: 'not_supervised',
        message: 'This machine was not started by install.sh, so it cannot update itself.',
      };
    }
    if (updating) return { code: 'update_in_progress', message: 'An update is already running on this machine.' };
    updating = true;
    const result = await applyUpdate({
      serverUrl: config.serverUrl,
      execPath: process.execPath,
      currentVersion: arcremoteVersion,
    });
    if (!result.ok) {
      updating = false;
      return { code: result.code, message: result.message };
    }
    setTimeout(() => void shutdown(`updated to ${result.version}`), EXIT_AFTER_UPDATE_MS);
    return { version: result.version };
  };

  const app = createApp({
    db,
    manager,
    claudeCodeVersion: sdkClaudeCodeVersion ?? null,
    selfUpdate: config.supervised && arcremoteIsRelease ? 'available' : 'not_supervised',
    update,
    log: (line) => console.error(line),
  });

  const tunnel = new TunnelClient({
    url: config.serverUrl,
    key: config.serverKey,
    machineId,
    machineName: config.name,
    version: arcremoteVersion,
    target: arcremoteTarget,
    fetch: (req) => app.fetch(req),
  });
  tunnel.start();

  if (config.supervised) {
    try {
      markArcremoteHealthy(process.execPath, arcremoteVersion);
    } catch (error) {
      console.warn(`arcremote: could not mark this binary healthy: ${describe(error)}`);
    }
  }

  const idleTimer = setInterval(() => manager.closeIdle(), CLOSE_IDLE_EVERY_MS);
  const usageTimer = setInterval(() => void manager.sampleUsage(), USAGE_TTL_MS);

  let stopping = false;
  async function shutdown(reason: string): Promise<void> {
    if (stopping) return;
    stopping = true;
    console.log(`arcremote: ${reason}; stopping`);
    clearInterval(idleTimer);
    clearInterval(usageTimer);
    try {
      await tunnel.stop();
      await manager.closeAll();
      db.$client.close();
    } catch (error) {
      console.warn(`arcremote: stop was not clean: ${describe(error)}`);
    }
    removePidFile();
    process.exit(0);
  }
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === '--version') {
    console.log(arcremoteVersion);
    return;
  }
  if (command === 'install-script') {
    const script = await embeddedText(EMBEDDED_INSTALL_SCRIPT);
    if (script === null) {
      console.error('arcremote: install.sh is not available in this build');
      process.exit(1);
    }
    process.stdout.write(script);
    return;
  }
  if (command === 'check-config') {
    try {
      loadConfig();
      console.log('ok');
    } catch (error) {
      console.error(describe(error));
      process.exit(1);
    }
    return;
  }
  if (command !== undefined) {
    console.error(`arcremote: unknown command "${command}" (expected --version, install-script or check-config)`);
    process.exit(2);
  }
  await start();
}

await main();
