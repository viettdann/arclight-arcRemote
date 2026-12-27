import {
  type ApiErrorBody,
  MACHINES_CHANGED,
  type MachineInfo,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  type OkResponse,
  RenameMachineRequest,
  ROUTES,
} from '@arcremote/shared/api';
import { changeStream } from '@arcremote/shared/change-stream';
import { type ArcremoteManifest, isReleaseVersion } from '@arcremote/shared/release';
import { Hono } from 'hono';
import { deleteMachine, getMachine, listMachines, renameMachine, type ServerDb } from '../db';
import { createMachineClient } from '../machine-client';
import type { ReleaseCatalog } from '../releases/catalog';
import type { TunnelRegistry, TunnelStatus } from '../tunnel/registry';
import { invalidRequest } from './keys';

export interface MachineRouteDeps {
  db: ServerDb;
  registry: TunnelRegistry;
  catalog: ReleaseCatalog;
}

const PREFIX = `${ROUTES.machines}/`;
// A message may carry MAX_IMAGES images of MAX_IMAGE_BYTES each; the machine enforces the per-image limits and answers with its own codes.
const MESSAGE_BODY_MAX_BYTES = MAX_IMAGES * MAX_IMAGE_BYTES + 1024 * 1024;
// ROUTES.machine.fileUpload: the one body the machine streams to disk instead of reading whole.
const FILE_UPLOAD_PATH = /^\/projects\/[^/]+\/files\/upload$/;

const unknownMachine: ApiErrorBody = { code: 'machine_not_found', message: 'Unknown machine' };

function updateVersion(status: TunnelStatus | undefined, release: ArcremoteManifest | null): string | null {
  if (!status?.online || release === null) return null;
  const { version, target } = status;
  if (version === null || target === null || !isReleaseVersion(version)) return null;
  const newer = release.targets[target] !== undefined && Bun.semver.order(release.version, version) > 0;
  return newer ? release.version : null;
}

export function machineRoutes(deps: MachineRouteDeps): Hono {
  const { db, registry, catalog } = deps;
  const app = new Hono();
  const client = (id: string) => createMachineClient((path, init) => registry.send(id, path, init));

  app.get(ROUTES.machines, async (c) => {
    const rows = listMachines(db);
    const statuses = registry.status(rows.map((row) => row.id));
    const release = await catalog.servable();
    const body: MachineInfo[] = rows.map((row) => {
      const status = statuses.get(row.id);
      return {
        id: row.id,
        name: row.name,
        online: status?.online ?? false,
        connectedAt: status?.connected_at ?? null,
        lastSeenAt: status?.last_seen_at ?? null,
        version: status?.version ?? null,
        target: status?.target ?? null,
        updateVersion: updateVersion(status, release),
      };
    });
    return c.json(body);
  });

  app.get(ROUTES.events, (c) =>
    changeStream((send) => {
      const onChange = () => send(MACHINES_CHANGED, {});
      registry.changes.on(MACHINES_CHANGED, onChange);
      return () => registry.changes.off(MACHINES_CHANGED, onChange);
    }, c.req.raw.signal),
  );

  app.patch('/api/machines/:id', async (c) => {
    const parsed = RenameMachineRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json(invalidRequest(parsed.error.issues), 400);
    if (!renameMachine(db, c.req.param('id'), parsed.data.name)) return c.json(unknownMachine, 404);
    registry.changes.emit(MACHINES_CHANGED);
    return c.json({ ok: true } satisfies OkResponse);
  });

  app.delete('/api/machines/:id', (c) => {
    const id = c.req.param('id');
    if (!deleteMachine(db, id)) return c.json(unknownMachine, 404);
    // After the row is gone, so the claim is released before the machine can reconnect.
    registry.disconnect([id]);
    registry.changes.emit(MACHINES_CHANGED);
    return c.json({ ok: true } satisfies OkResponse);
  });

  app.all('/api/machines/:id/*', async (c) => {
    // Sliced from the raw pathname so percent-encoded segments reach the machine unchanged.
    const afterPrefix = new URL(c.req.url).pathname.slice(PREFIX.length);
    const slash = afterPrefix.indexOf('/');
    // Hono's wildcard also matches the bare machine path; only PATCH and DELETE exist there.
    if (slash < 0) return c.json({ code: 'not_found', message: 'Not found' } satisfies ApiErrorBody, 404);
    const id = c.req.param('id');
    if (!getMachine(db, id)) return c.json(unknownMachine, 404);
    const path = afterPrefix.slice(slash);
    if (Number(c.req.header('content-length') ?? 0) > MESSAGE_BODY_MAX_BYTES && !FILE_UPLOAD_PATH.test(path)) {
      return c.json({ code: 'body_too_large', message: 'The request is too large.' } satisfies ApiErrorBody, 413);
    }
    return client(id).forward(c.req.raw, path);
  });

  return app;
}
