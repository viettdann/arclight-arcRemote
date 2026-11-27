import { join } from 'node:path';
import { ROUTES } from '@arcremote/shared/api';
import { formatManifest } from '@arcremote/shared/release';
import { Hono } from 'hono';
import type { ReleaseCatalog } from '../releases/catalog';

const SERVER_URL_PLACEHOLDER = '__ARCREMOTE_SERVER_URL__';

const notFound = () => Response.json({ code: 'not_found', message: 'Not found' }, { status: 404 });

export function releaseRoutes(deps: { catalog: ReleaseCatalog; publicUrl: string }): Hono {
  const { catalog, publicUrl } = deps;
  const app = new Hono();

  // install.sh and the manifest change in place on every release, so a CDN in front must revalidate them.
  app.get(ROUTES.installScript, async () => {
    if (catalog.dir === undefined) return notFound();
    const file = Bun.file(join(catalog.dir, 'install.sh'));
    if (!(await file.exists())) return notFound();
    // A function replacement, so `$` sequences in the URL are never read as replacement patterns.
    const script = (await file.text()).replaceAll(SERVER_URL_PLACEHOLDER, () => publicUrl);
    return new Response(script, {
      headers: { 'content-type': 'text/x-shellscript; charset=utf-8', 'cache-control': 'no-cache' },
    });
  });

  // Only targets whose tarball verifies are listed, so a corrupted one is never offered.
  app.get(ROUTES.manifest, async () => {
    const servable = await catalog.servable();
    if (servable === null) return notFound();
    return new Response(formatManifest(servable), {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' },
    });
  });

  app.get('/arcremote/download/:file', async (c) => {
    const name = c.req.param('file');
    const servable = await catalog.servable();
    // Only names of verified targets are served, so the parameter never reaches the filesystem as a path.
    const entry = Object.values(servable?.targets ?? {}).find((t) => t.file === name);
    if (catalog.dir === undefined || entry === undefined) return notFound();
    const etag = `"${entry.sha256}"`;
    // no-cache makes a CDN revalidate every download; a matching etag answers 304 so it serves its own copy.
    const cacheHeaders = { etag, 'cache-control': 'no-cache' };
    const ifNoneMatch = c.req.header('if-none-match');
    if (ifNoneMatch?.split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) {
      return new Response(null, { status: 304, headers: cacheHeaders });
    }
    return new Response(Bun.file(join(catalog.dir, name)), {
      headers: { 'content-type': 'application/gzip', 'accept-ranges': 'bytes', ...cacheHeaders },
    });
  });

  return app;
}
