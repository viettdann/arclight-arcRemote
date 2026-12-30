import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MACHINES_CHANGED, ROUTES } from '@arcremote/shared/api';
import type { Hono } from 'hono';
import { openDb } from '../src/db';
import { createApp } from '../src/main';
import { ReleaseCatalog } from '../src/releases/catalog';
import { authorizeTunnel } from '../src/tunnel/authorize';
import { TunnelRegistry } from '../src/tunnel/registry';

const MARKER = 'routes-test-index-marker-7f3a';
const unknownMachine = { code: 'machine_not_found', message: 'Unknown machine' };
const notFound = { code: 'not_found', message: 'Not found' };

let clientDist: string;
let app: Hono;
let registry: TunnelRegistry;

beforeAll(async () => {
  clientDist = await mkdtemp(join(tmpdir(), 'arcremote-routes-'));
  await writeFile(join(clientDist, 'index.html'), `<!doctype html><title>${MARKER}</title>`);
  await mkdir(join(clientDist, 'assets'));
  await writeFile(join(clientDist, 'assets', 'app.js'), 'console.log(1);');
  const db = openDb(':memory:');
  registry = new TunnelRegistry(authorizeTunnel(db));
  app = createApp({ db, registry, catalog: new ReleaseCatalog(undefined), publicUrl: 'http://localhost', clientDist });
});

afterAll(async () => {
  await rm(clientDist, { recursive: true, force: true });
});

function request(path: string, init: RequestInit = {}): Response | Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('host')) headers.set('host', 'localhost');
  return app.request(`http://localhost${path}`, { ...init, headers });
}

describe('SPA fallback', () => {
  for (const path of ['/sessions/abc', '/projects/p1/sessions/s1', '/machines/m1']) {
    test(`deep link ${path} serves index.html uncached`, async () => {
      const res = await request(path);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(MARKER);
      expect(res.headers.get('cache-control')).toBe('no-cache');
    });
  }

  test('/ serves index.html', async () => {
    const res = await request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(MARKER);
  });
});

describe('HEAD on the machine change feed', () => {
  test('leaves no listener behind (GHSA-mw99-gmf7-9h45)', async () => {
    const baseline = registry.changes.listenerCount(MACHINES_CHANGED);
    for (let i = 0; i < 3; i++) {
      const res = await request(ROUTES.events, { method: 'HEAD' });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toStartWith('text/event-stream');
      await Bun.sleep(0);
      expect(registry.changes.listenerCount(MACHINES_CHANGED)).toBe(baseline);
    }
  });
});

describe('static assets', () => {
  test('an existing asset is served immutable', async () => {
    const res = await request('/assets/app.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  });

  for (const path of ['/assets/missing.js', '/assets/a/b/missing.js']) {
    test(`missing asset ${path} is 404 without index.html`, async () => {
      const res = await request(path);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(MARKER);
    });
  }
});

describe('unknown API paths', () => {
  for (const path of ['/api/unknown', '/api/a/b/c', '/api']) {
    test(`GET ${path} is JSON not_found`, async () => {
      const res = await request(path);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { code: string }).code).toBe('not_found');
    });
  }

  test('POST /arcremote/unknown/deep is JSON not_found', async () => {
    const res = await request('/arcremote/unknown/deep', { method: 'POST' });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe('not_found');
  });
});

describe('Host and Origin checks', () => {
  test('a foreign Host on a multi-segment path is refused', async () => {
    const res = await request('/sessions/abc', { headers: { host: 'evil.example' } });
    expect(res.status).toBe(421);
    expect(((await res.json()) as { code: string }).code).toBe('host_not_allowed');
  });

  test('a cross-site POST is refused', async () => {
    const res = await request('/api/machines', { method: 'POST', headers: { origin: 'http://evil.example' } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('origin_not_allowed');
  });
});

describe('machine proxy', () => {
  for (const path of ['/api/machines/unknown-id/projects', '/api/machines/unknown-id/projects/p1/files/text']) {
    test(`${path} reaches the proxy and reports the unknown machine`, async () => {
      const res = await request(path);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(unknownMachine);
    });
  }

  test('the bare machine path is generic not_found', async () => {
    const res = await request('/api/machines/unknown-id');
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).not.toContain(MARKER);
    expect(JSON.parse(body)).toEqual(notFound);
  });

  test('a trailing slash after the machine id reaches the proxy', async () => {
    const res = await request('/api/machines/unknown-id/');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(unknownMachine);
  });
});
