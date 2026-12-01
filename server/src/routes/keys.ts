import {
  type ApiErrorBody,
  type ApiKeyInfo,
  CreateKeyRequest,
  type CreateKeyResponse,
  MACHINES_CHANGED,
  type OkResponse,
  ROUTES,
} from '@arcremote/shared/api';
import { Hono } from 'hono';
import { createApiKey, deleteApiKey, listApiKeys, type ServerDb } from '../db';
import type { TunnelRegistry } from '../tunnel/registry';

export interface KeyRouteDeps {
  db: ServerDb;
  registry: TunnelRegistry;
}

/** The first schema issue as `path: message`, or the fallback when the body was not JSON at all. */
export function invalidRequest(issues: readonly { path: PropertyKey[]; message: string }[]): ApiErrorBody {
  const issue = issues[0];
  const message = issue ? [issue.path.join('.'), issue.message].filter(Boolean).join(': ') : 'Invalid request body';
  return { code: 'invalid_request', message };
}

export function keyRoutes(deps: KeyRouteDeps): Hono {
  const { db, registry } = deps;
  const app = new Hono();

  app.get(ROUTES.keys, (c) => c.json(listApiKeys(db) satisfies ApiKeyInfo[]));

  app.post(ROUTES.keys, async (c) => {
    const parsed = CreateKeyRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json(invalidRequest(parsed.error.issues), 400);
    return c.json(createApiKey(db, parsed.data.name) satisfies CreateKeyResponse);
  });

  app.delete('/api/keys/:id', (c) => {
    const machineIds = deleteApiKey(db, c.req.param('id'));
    // After the rows are gone, so a reconnect on the revoked key finds nothing to authorize against.
    registry.disconnect(machineIds);
    if (machineIds.length > 0) registry.changes.emit(MACHINES_CHANGED);
    return c.json({ ok: true } satisfies OkResponse);
  });

  return app;
}
