import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ClaudeUsageHistoryResponse,
  ClaudeUsageResponse,
  DirSearchResponse,
  DirsResponse,
  MachineStatus,
  ModelsResponse,
} from '@arcremote/shared/api';
import { UpdateMachineRequest } from '@arcremote/shared/api';
import { rankFileMatches } from '@arcremote/shared/file-rank';
import { type Context, Hono } from 'hono';
import type { AppDeps } from '../app';
import { listClaudeUsageSamples } from '../db';
import { listMatchingDirs, RipgrepUnavailableError, ripgrepAvailable } from '../ripgrep';
import { resolveUserPath } from '../user-path';
import { arcremoteTarget, arcremoteVersion } from '../version';

function fail(c: Context, status: 400 | 404 | 501, code: string, message: string): Response {
  return c.json({ code, message }, status);
}

// A symlink counts when it points at a directory, so a linked project folder can be opened.
async function isDirectory(
  path: string,
  entry: { isDirectory(): boolean; isSymbolicLink(): boolean },
): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export function machineRoutes(deps: AppDeps): Hono {
  const app = new Hono();

  app.get('/status', async (c) => {
    const status: MachineStatus = {
      version: arcremoteVersion,
      target: arcremoteTarget,
      claudeCodeVersion: deps.claudeCodeVersion,
      ripgrep: await ripgrepAvailable(),
      selfUpdate: deps.selfUpdate,
    };
    return c.json(status);
  });

  app.get('/models', async (c) => c.json((await deps.manager.models()) satisfies ModelsResponse));

  app.get('/usage', async (c) => c.json((await deps.manager.usage()) satisfies ClaudeUsageResponse));

  app.get('/usage/history', (c) =>
    c.json({ samples: listClaudeUsageSamples(deps.db) } satisfies ClaudeUsageHistoryResponse),
  );

  app.get('/dirs', async (c) => {
    const path = resolveUserPath(c.req.query('path') || homedir());
    if (path === null) return fail(c, 400, 'path_not_absolute', 'The path must be absolute or start with ~.');
    try {
      const entries = await readdir(path, { withFileTypes: true });
      const names: string[] = [];
      for (const entry of entries) {
        if (await isDirectory(join(path, entry.name), entry)) names.push(entry.name);
      }
      names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const parent = dirname(path);
      const body: DirsResponse = {
        path,
        parent: parent === path ? null : parent,
        entries: names.map((name) => ({ name })),
      };
      return c.json(body);
    } catch {
      return fail(c, 404, 'dir_not_found', `The folder ${path} does not exist or cannot be read.`);
    }
  });

  app.get('/dirs/search', async (c) => {
    const root = resolveUserPath(c.req.query('root') || homedir());
    if (root === null) return fail(c, 400, 'path_not_absolute', 'The path must be absolute or start with ~.');
    const q = c.req.query('q') ?? '';
    if (!(await stat(root).catch(() => null))?.isDirectory()) {
      return fail(c, 404, 'dir_not_found', `The folder ${root} does not exist or cannot be read.`);
    }
    try {
      const { dirs, truncated } = await listMatchingDirs(root, q, { signal: c.req.raw.signal });
      const body: DirSearchResponse = { root, matches: rankFileMatches(dirs, q), truncated };
      return c.json(body);
    } catch (error) {
      if (error instanceof RipgrepUnavailableError) {
        return fail(c, 501, 'ripgrep_unavailable', 'ripgrep is not installed on this machine.');
      }
      throw error;
    }
  });

  app.post('/update', async (c) => {
    // A request without a body is an older client's, which knows no `force`.
    const body = UpdateMachineRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return fail(c, 400, 'invalid_request', 'The update request is not valid.');
    return c.json(await deps.update(body.data.force ?? false));
  });

  return app;
}
