import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { DeployResponse, DeployRun, SaveDeployRequest } from '@arcremote/shared/api';
import { childEnv } from './child-env';
import { type ArcremoteDb, type DeployRow, deleteDeploy, getDeploy, putDeployCwd, putDeployRun } from './db';
import { resolveUserPath } from './user-path';

const STOP_GRACE_MS = 10_000;

const STATUS = {
  not_a_directory: 400,
  deploy_not_set_up: 409,
  deploy_running: 409,
  deploy_not_started: 400,
} as const;

export class DeployError extends Error {
  readonly code: keyof typeof STATUS;
  readonly status: (typeof STATUS)[keyof typeof STATUS];

  constructor(code: keyof typeof STATUS, message: string) {
    super(message);
    this.name = 'DeployError';
    this.code = code;
    this.status = STATUS[code];
  }
}

interface RunningDeploy {
  pid: number;
  stopped: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
}

async function requireDirectory(path: string): Promise<void> {
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) throw new DeployError('not_a_directory', `${path} is not an existing folder.`);
}

// The negative pid reaches the whole process group, so what the script started stops with it.
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already exited.
  }
}

/** Holds one deploy script per project folder and runs it; a run belongs to arcremote, not to the request that started it. */
export class DeployRunner {
  private readonly running = new Map<string, RunningDeploy>();
  private readonly db: ArcremoteDb;
  private readonly dir: string;

  constructor(db: ArcremoteDb, dataDir: string) {
    this.db = db;
    this.dir = join(dataDir, 'deploy');
  }

  /** The folder's name for the reader, a hash of its whole path to tell two of the same name apart. */
  private scriptPath(projectPath: string): string {
    const name = basename(projectPath).replace(/[^A-Za-z0-9._-]+/g, '-');
    const hash = new Bun.CryptoHasher('sha256').update(projectPath).digest('hex').slice(0, 8);
    return join(this.dir, `${name}-${hash}.sh`);
  }

  async get(projectPath: string): Promise<DeployResponse> {
    const scriptPath = this.scriptPath(projectPath);
    const script = await readFile(scriptPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const row = getDeploy(this.db, projectPath);
    return { scriptPath, script, cwd: row?.cwd ?? projectPath, lastRun: this.lastRun(row) };
  }

  private lastRun(row: DeployRow | null): DeployRun | null {
    if (row === null || row.startedAt === null) return null;
    const { startedAt, finishedAt, exitCode } = row;
    let state: DeployRun['state'];
    if (finishedAt === null) state = this.running.has(row.projectPath) ? 'running' : 'interrupted';
    else if (exitCode === null) state = 'stopped';
    else state = exitCode === 0 ? 'succeeded' : 'failed';
    return { state, startedAt, finishedAt, exitCode };
  }

  async save(projectPath: string, request: SaveDeployRequest): Promise<DeployResponse> {
    const cwd = resolveUserPath(request.cwd);
    if (cwd === null) throw new DeployError('not_a_directory', 'The folder must be absolute or start with ~.');
    await requireDirectory(cwd);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (request.script !== undefined) {
      const scriptPath = this.scriptPath(projectPath);
      const temporary = `${scriptPath}.${crypto.randomUUID()}`;
      try {
        const content = request.script.endsWith('\n') ? request.script : `${request.script}\n`;
        // Replaced, never rewritten: bash reads a running script from the file as it goes.
        await writeFile(temporary, content, { mode: 0o600 });
        await rename(temporary, scriptPath);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    putDeployCwd(this.db, projectPath, cwd);
    return this.get(projectPath);
  }

  async run(projectPath: string): Promise<DeployResponse> {
    const { scriptPath, script, cwd } = await this.get(projectPath);
    if (script === null) throw new DeployError('deploy_not_set_up', 'This folder has no deploy script yet.');
    await requireDirectory(cwd);
    // No await from this check to `running.set`, or two requests could both start the script.
    if (this.running.has(projectPath)) throw new DeployError('deploy_running', 'This deploy is already running.');
    let proc: Bun.Subprocess;
    try {
      proc = Bun.spawn(['bash', scriptPath], {
        cwd,
        env: childEnv(),
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        detached: true,
      });
    } catch {
      throw new DeployError('deploy_not_started', 'bash could not be started on this machine.');
    }
    const deploy: RunningDeploy = { pid: proc.pid, stopped: false };
    const startedAt = Date.now();
    this.running.set(projectPath, deploy);
    // A script Claude wrote for a folder nobody saved has no row to record the run in yet.
    putDeployCwd(this.db, projectPath, cwd);
    putDeployRun(this.db, projectPath, { startedAt, finishedAt: null, exitCode: null });
    void proc.exited.then((code) => {
      clearTimeout(deploy.killTimer);
      this.running.delete(projectPath);
      const exitCode = deploy.stopped ? null : code;
      putDeployRun(this.db, projectPath, { startedAt, finishedAt: Date.now(), exitCode });
    });
    return this.get(projectPath);
  }

  async stop(projectPath: string): Promise<DeployResponse> {
    const deploy = this.running.get(projectPath);
    if (deploy && !deploy.stopped) {
      deploy.stopped = true;
      signalGroup(deploy.pid, 'SIGTERM');
      deploy.killTimer = setTimeout(() => signalGroup(deploy.pid, 'SIGKILL'), STOP_GRACE_MS);
    }
    return this.get(projectPath);
  }

  /** Drops the script and everything stored about it, for a project leaving the list. */
  async remove(projectPath: string): Promise<void> {
    if (this.running.has(projectPath)) {
      throw new DeployError('deploy_running', 'Its deploy is still running. Wait for it to finish, or stop it first.');
    }
    await rm(this.scriptPath(projectPath), { force: true });
    deleteDeploy(this.db, projectPath);
  }
}
