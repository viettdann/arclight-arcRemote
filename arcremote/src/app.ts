import type { MachineStatus, UpdateResponse } from '@arcremote/shared/api';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { DeployRunner } from './deploy';
import { machineRoutes } from './routes/machine';
import { projectRoutes } from './routes/projects';
import { sessionRoutes } from './routes/sessions';
import { SessionError, type SessionManager } from './session/session-manager';
import type { ArcremoteDb } from './db';

export interface AppDeps {
  db: ArcremoteDb;
  manager: SessionManager;
  deploys: DeployRunner;
  /** The Claude Code version the SDK ships; null when it cannot be read. */
  claudeCodeVersion: string | null;
  selfUpdate: MachineStatus['selfUpdate'];
  update: (force: boolean) => Promise<UpdateResponse>;
  log?: (line: string) => void;
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  app.route('/', machineRoutes(deps));
  app.route('/', projectRoutes(deps));
  app.route('/', sessionRoutes(deps));
  app.notFound((c) => c.json({ code: 'not_found', message: 'No such route on this machine.' }, 404));
  app.onError((error, c) => {
    if (error instanceof SessionError) {
      return c.json({ code: error.code, message: error.message }, error.status as ContentfulStatusCode);
    }
    deps.log?.(`arcremote-app: ${c.req.method} ${c.req.path} failed: ${error instanceof Error ? error.stack : error}`);
    return c.json({ code: 'internal_error', message: 'The machine hit an internal error.' }, 500);
  });
  return app;
}
