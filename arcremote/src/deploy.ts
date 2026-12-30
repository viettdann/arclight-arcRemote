import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type {
  DeployGeneration,
  DeployResponse,
  DeployRun,
  GenerateDeployRequest,
  SaveDeployRequest,
} from '@arcremote/shared/api';
import { childEnv } from './child-env';
import { type ArcremoteDb, type DeployRow, deleteDeploy, getDeploy, putDeployCwd, putDeployRun } from './db';
import { resolveUserPath } from './user-path';

const STOP_GRACE_MS = 10_000;

const STATUS = {
  not_a_directory: 400,
  deploy_not_set_up: 409,
  deploy_running: 409,
  deploy_not_started: 400,
  deploy_generating: 409,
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

/** Has Claude write a script, reading `projectPath` and `cwd`; rejects with a message for the user. */
export type GenerateScript = (request: {
  projectPath: string;
  cwd: string;
  prompt: string;
  abort: AbortController;
}) => Promise<string>;

interface Generation {
  abort: AbortController;
  view: DeployGeneration;
}

// The user can edit anything out of their prompt, so what the run depends on is added here.
function scriptPrompt(projectPath: string, cwd: string, { prompt, script }: GenerateDeployRequest): string {
  const rules = `The project is in ${projectPath} and the script runs from ${cwd}. You can only read files here. Answer with the whole script; the user reviews it before it is saved.`;
  return [prompt, rules, ...(script === undefined ? [] : [`The current script:\n\n${script}`])].join('\n\n');
}

async function requireDirectory(path: string): Promise<void> {
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) throw new DeployError('not_a_directory', `${path} is not an existing folder.`);
}

async function resolveRunFolder(path: string): Promise<string> {
  const cwd = resolveUserPath(path);
  if (cwd === null) throw new DeployError('not_a_directory', 'The folder must be absolute or start with ~.');
  await requireDirectory(cwd);
  return cwd;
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
  private readonly generations = new Map<string, Generation>();
  private readonly db: ArcremoteDb;
  private readonly dir: string;
  private readonly generateScript: GenerateScript;

  constructor(db: ArcremoteDb, dataDir: string, generateScript: GenerateScript) {
    this.db = db;
    this.generateScript = generateScript;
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
    return {
      scriptPath,
      script,
      cwd: row?.cwd ?? projectPath,
      lastRun: this.lastRun(row),
      generation: this.generations.get(projectPath)?.view ?? null,
    };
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
    const cwd = await resolveRunFolder(request.cwd);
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
    return this.discardGeneration(projectPath);
  }

  /** Starts Claude on the script and returns at once; `get` reports how it goes, whoever asks. */
  async generate(projectPath: string, request: GenerateDeployRequest): Promise<DeployResponse> {
    const cwd = await resolveRunFolder(request.cwd);
    // No await from this check to `generations.set`, or two requests could both start Claude.
    if (this.generations.get(projectPath)?.view.state === 'running') {
      throw new DeployError('deploy_generating', 'Claude is already writing this script.');
    }
    const abort = new AbortController();
    const generation: Generation = { abort, view: { state: 'running', cwd } };
    this.generations.set(projectPath, generation);
    // A discarded generation has left the map by the time it settles, so its result goes nowhere.
    void this.generateScript({
      projectPath,
      cwd,
      prompt: scriptPrompt(projectPath, cwd, request),
      abort,
    }).then(
      (script) => {
        generation.view = { state: 'done', cwd, script };
      },
      (error) => {
        generation.view = { state: 'failed', cwd, message: error instanceof Error ? error.message : String(error) };
      },
    );
    return this.get(projectPath);
  }

  /** Stops Claude if it is still writing, and drops what it wrote. */
  async discardGeneration(projectPath: string): Promise<DeployResponse> {
    this.generations.get(projectPath)?.abort.abort();
    this.generations.delete(projectPath);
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
    await this.discardGeneration(projectPath);
    await rm(this.scriptPath(projectPath), { force: true });
    deleteDeploy(this.db, projectPath);
  }
}
