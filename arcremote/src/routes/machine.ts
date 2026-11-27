import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { DirsResponse, MachineStatus, ModelsResponse } from '@arcremote/shared/api';
import { type Context, Hono } from 'hono';
import type { AppDeps } from '../app';
import { ripgrepAvailable } from '../mentions';
import { arcremoteTarget, arcremoteVersion } from '../version';

function fail(c: Context, status: 400 | 404, code: string, message: string): Response {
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

  app.get('/dirs', async (c) => {
    const requested = c.req.query('path') || homedir();
    if (!isAbsolute(requested)) return fail(c, 400, 'path_not_absolute', 'The path must be absolute.');
    const path = resolve(requested);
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

  app.post('/update', async (c) => c.json(await deps.update()));

  return app;
}
