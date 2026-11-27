import type { Database } from 'bun:sqlite';
import { resolve } from 'node:path';
import { type ApiErrorBody, type HealthResponse, MAX_IMAGE_BYTES, MAX_IMAGES, ROUTES } from '@arcremote/shared/api';
import { TUNNEL_PATH } from '@arcremote/shared/tunnel';
import { serveStatic } from '@hono/bun';
import type { Server, WebSocketHandler } from 'bun';
import { type Context, Hono } from 'hono';
import { openDb } from './db';
import { loadServerEnv, type ServerEnv } from './env';
import { ReleaseCatalog, type ReleasesView } from './releases/catalog';
import { keyRoutes } from './routes/keys';
import { machineRoutes } from './routes/machines';
import { releaseRoutes } from './routes/releases';
import { authorizeTunnel } from './tunnel/authorize';
import { TunnelRegistry, type TunnelSocketData } from './tunnel/registry';

export interface AppDeps {
  db: Database;
  registry: TunnelRegistry;
  catalog: ReleaseCatalog;
  /** Origin written into the served install.sh. */
  publicUrl: string;
  /** The client build output; defaults to the repository's `client/dist`, which may be absent. */
  clientDist?: string;
}

const notFoundBody: ApiErrorBody = { code: 'not_found', message: 'Not found' };

/** The repository root is two levels above `server/src`. */
export function defaultClientDist(): string {
  return resolve(import.meta.dir, '../../client/dist');
}

// index.html must be refetched every load so a deploy takes effect; hashed /assets/ files never change once built.
function setCacheControl(path: string, c: Context): void {
  if (path.endsWith('.html')) c.header('Cache-Control', 'no-cache');
  else if (/(^|\/)assets\//.test(path)) c.header('Cache-Control', 'public, max-age=31536000, immutable');
}

export function createApp(deps: AppDeps): Hono {
  const { db, registry, catalog, publicUrl } = deps;
  const clientDist = deps.clientDist ?? defaultClientDist();
  const app = new Hono();

  app.onError((err, c) => {
    console.error(err);
    return c.json({ code: 'internal_error', message: 'Internal server error' } satisfies ApiErrorBody, 500);
  });
  app.notFound((c) => c.json(notFoundBody, 404));

  // Browser routes are unauthenticated here by design, so they must only answer requests that came for this app: a rebinding page fails the Host check, a cross-site form or fetch fails the Origin check.
  const publicHost = new URL(publicUrl).host;
  const allowedHost = (host: string | undefined): boolean => {
    if (host === undefined) return false;
    if (host === publicHost) return true;
    const name = host.replace(/:\d+$/, '');
    return name === 'localhost' || name === '127.0.0.1' || name === '[::1]';
  };
  app.use('*', async (c, next) => {
    const path = c.req.path;
    const machineFacing = path === ROUTES.health || path === ROUTES.installScript || path.startsWith('/arcremote/');
    if (machineFacing) return next();
    if (!allowedHost(c.req.header('host'))) {
      const message = `This server only answers for ${publicHost}. The reverse proxy must pass the original Host header.`;
      return c.json({ code: 'host_not_allowed', message } satisfies ApiErrorBody, 421);
    }
    const origin = c.req.header('origin');
    const safe = c.req.method === 'GET' || c.req.method === 'HEAD';
    if (!safe && origin !== undefined && !allowedHost(URL.canParse(origin) ? new URL(origin).host : undefined)) {
      return c.json(
        { code: 'origin_not_allowed', message: 'Cross-site requests are not accepted.' } satisfies ApiErrorBody,
        403,
      );
    }
    return next();
  });

  app.get(ROUTES.health, (c) => c.json({ status: 'ok' } satisfies HealthResponse));
  app.route('/', releaseRoutes({ catalog, publicUrl }));
  app.route('/', keyRoutes({ db, registry }));
  app.route('/', machineRoutes({ db, registry, catalog }));

  app.all('/api/*', (c) => c.json(notFoundBody, 404));
  app.all('/api', (c) => c.json(notFoundBody, 404));
  // A machine-facing path that no route above served must not fall through to index.html.
  app.all('/arcremote/*', (c) => c.json(notFoundBody, 404));

  // Mounted even when the directory is absent: a missing file falls through, so a later client build is picked up.
  app.get('*', serveStatic({ root: clientDist, onFound: setCacheControl }));
  // A chunk missing after a deploy must 404, not load index.html as JavaScript.
  app.get('/assets/*', (c) => c.text('not found', 404));
  app.get('*', serveStatic({ root: clientDist, path: 'index.html', onFound: setCacheControl }));

  return app;
}

/** Database errors from `authorize` would otherwise reach Bun's default handler. */
export async function upgradeTunnel(
  registry: TunnelRegistry,
  req: Request,
  server: Server<TunnelSocketData>,
): Promise<Response | undefined> {
  try {
    return await registry.upgrade(req, server);
  } catch (err) {
    console.error(err);
    return Response.json({ code: 'unavailable', message: 'Tunnel is unavailable' }, { status: 503 });
  }
}

/** The `Bun.serve` options that put the tunnel endpoint in front of `fetch`. */
export function serveOptions(
  registry: TunnelRegistry,
  fetch: (req: Request) => Response | Promise<Response>,
): {
  idleTimeout: number;
  maxRequestBodySize: number;
  fetch: (req: Request, server: Server<TunnelSocketData>) => Response | Promise<Response | undefined>;
  websocket: WebSocketHandler<TunnelSocketData>;
  error: (err: Error) => Response;
} {
  return {
    // SSE connections idle between events; Bun's default 10s idle timeout would cut them.
    idleTimeout: 0,
    // A message may carry MAX_IMAGES images of MAX_IMAGE_BYTES each; the machine enforces the per-image limits and answers with its own codes.
    maxRequestBodySize: MAX_IMAGES * MAX_IMAGE_BYTES + 1024 * 1024,
    fetch: (req, server) =>
      new URL(req.url).pathname === TUNNEL_PATH ? upgradeTunnel(registry, req, server) : fetch(req),
    websocket: registry.websocket,
    error: (err) => {
      console.error(err);
      return Response.json({ code: 'internal_error', message: 'Internal server error' }, { status: 500 });
    },
  };
}

/** Startup warnings for a releases dir that would serve less than its manifest lists. */
function logReleaseStatus(view: ReleasesView, dir: string | undefined): void {
  if (!view.configured) return;
  if (view.manifest !== 'ok') console.warn(`releases: manifest.json ${view.manifest} in ${dir ?? 'releases dir'}`);
  for (const t of view.targets) if (t.status !== 'ok') console.warn(`releases: ${t.target} ${t.status} (${t.file})`);
}

function main(): void {
  let env: ServerEnv;
  let registry: TunnelRegistry;
  let catalog: ReleaseCatalog;
  let app: Hono;
  try {
    env = loadServerEnv();
    const db = openDb(env.dbPath);
    registry = new TunnelRegistry(authorizeTunnel(db));
    catalog = new ReleaseCatalog(env.releasesDir);
    app = createApp({ db, registry, catalog, publicUrl: env.publicUrl });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const server = Bun.serve<TunnelSocketData>({
    hostname: env.host,
    port: env.port,
    ...serveOptions(registry, (req) => app.fetch(req)),
  });
  void catalog
    .verify()
    .then((view) => logReleaseStatus(view, env.releasesDir))
    .catch((err) => console.error(err));
  console.log(`server listening on http://${server.hostname}:${server.port}`);
}

if (import.meta.main) main();
