import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { UpdateResponse } from '@arcremote/shared/api';
import { createApp } from './app';
import { type ClaudeManifest, ensureClaudeBin, sdkClaudeCodeVersion } from './claude-bin';
import { ARCREMOTE_DB_FILE, arcremoteDataDir, loadConfig } from './config';
import { checkArcremoteDbUpgrade, getOrCreateMachineId, openDb } from './db';
import { DeployRunner } from './deploy';
import { EMBEDDED_CLAUDE_MANIFEST, EMBEDDED_INSTALL_SCRIPT, embeddedText, syncInstallScript } from './embedded';
import { CLAUDE_OWNER_ENV } from './child-env';
import { findPidsByEnv, isAlive, readStarttime, stopPids } from './proc';
import { deleteOrphanedSessionRows } from './session/orphaned-sessions';
import { SessionManager, USAGE_TTL_MS } from './session/session-manager';
import { TunnelClient } from './tunnel-client';
import { applyUpdate, markArcremoteHealthy } from './update';
import { arcremoteIsRelease, arcremoteTarget, arcremoteVersion } from './version';

const CLOSE_IDLE_EVERY_MS = 60_000;
// Long enough for the update response to cross the tunnel before the process exits and the service restarts it.
const EXIT_AFTER_UPDATE_MS = 500;
const ORPHAN_STOP_GRACE_MS = 3_000;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

  try {
    // Only one arcremote runs per data directory, so anything still tagged with this machine was left by an earlier one that died.
    const orphans = await findPidsByEnv(CLAUDE_OWNER_ENV, (value) => value.startsWith(`${machineId}/`));
    if (orphans.length > 0) {
      console.log(`arcremote: stopping ${orphans.length} process(es) left by an earlier run`);
      await stopPids(orphans, ORPHAN_STOP_GRACE_MS);
    }
  } catch (error) {
    console.warn(`arcremote: could not look for processes left by an earlier run: ${describe(error)}`);
  }

  try {
    // Before the tunnel starts, so no session can be continued while its row is being judged.
    const deleted = await deleteOrphanedSessionRows(db);
    if (deleted > 0) console.log(`arcremote: deleted the stored data of ${deleted} session(s) with no transcript left`);
  } catch (error) {
    console.warn(`arcremote: could not delete the stored data of sessions with no transcript: ${describe(error)}`);
  }

  const manager = new SessionManager({
    db,
    machineId,
    claudeBin,
    clientApp: `arcremote/${arcremoteVersion}`,
    log: (line) => console.log(line),
  });

  let updating = false;
  const update = async (force: boolean): Promise<UpdateResponse> => {
    if (!config.supervised || !arcremoteIsRelease) {
      return {
        code: 'not_supervised',
        message: 'This machine was not started by install.sh, so it cannot update itself.',
      };
    }
    if (updating) return { code: 'update_in_progress', message: 'An update is already running on this machine.' };
    const running = manager.runningTurns();
    if (running > 0 && !force) {
      return {
        code: 'turns_running',
        message: `${running} session${running === 1 ? ' is' : 's are'} in the middle of a turn; updating restarts arcremote and cuts ${running === 1 ? 'it' : 'them'} off.`,
      };
    }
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
    deploys: new DeployRunner(db, config.dataDir, (request) => manager.generateDeployScript(request)),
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
  if (command === 'check-upgrade') {
    try {
      checkArcremoteDbUpgrade(join(arcremoteDataDir(), ARCREMOTE_DB_FILE));
      console.log('ok');
    } catch (error) {
      console.error(describe(error));
      process.exit(1);
    }
    return;
  }
  if (command !== undefined) {
    console.error(
      `arcremote: unknown command "${command}" (expected --version, install-script, check-config or check-upgrade)`,
    );
    process.exit(2);
  }
  await start();
}

await main();
