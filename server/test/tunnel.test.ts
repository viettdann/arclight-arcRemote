import { afterEach, expect, test } from 'bun:test';
import { TunnelClient } from '@arcremote/arcremote/src/tunnel-client';
import { CLOSE_REVOKED, MACHINE_ID_HEADER, tunnelUrl } from '@arcremote/shared/tunnel';
import { createApiKey, openDb } from '../src/db';
import { createApp, serveOptions } from '../src/main';
import { ReleaseCatalog } from '../src/releases/catalog';
import { authorizeTunnel } from '../src/tunnel/authorize';
import { TunnelRegistry } from '../src/tunnel/registry';

const MACHINE_ID = 'arc-test01';
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function startServer(opts: { maxBufferBytes?: number } = {}) {
  const db = openDb(':memory:');
  const registry = new TunnelRegistry(authorizeTunnel(db), opts);
  const app = createApp({ db, registry, catalog: new ReleaseCatalog(undefined), publicUrl: 'http://localhost' });
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', ...serveOptions(registry, (req) => app.fetch(req)) });
  cleanups.push(() => server.stop(true));
  const origin = `http://127.0.0.1:${server.port}`;
  return { db, registry, origin, key: createApiKey(db, 'test') };
}

async function connectMachine(
  origin: string,
  key: string,
  fetch: (req: Request) => Response | Promise<Response>,
): Promise<TunnelClient> {
  const connected = Promise.withResolvers<void>();
  const client = new TunnelClient({
    url: origin,
    key,
    machineId: MACHINE_ID,
    version: 'dev',
    target: 'linux-x64',
    fetch,
    log: () => {},
    warn: () => {},
    onConnected: () => connected.resolve(),
  });
  client.start();
  cleanups.push(() => client.stop());
  await connected.promise;
  return client;
}

test('a streamed request body and a streamed response cross the tunnel intact', async () => {
  const { origin, key } = startServer();
  // The machine answers before the request body ends and echoes it chunk by chunk, so both directions stream at once.
  await connectMachine(origin, key.key, (req) => {
    const url = new URL(req.url);
    return url.pathname === '/echo/path' && url.search === '?x=1'
      ? new Response(req.body)
      : new Response(null, { status: 404 });
  });

  // Larger than CHUNK_MAX several times over, and not a multiple of it, so chunk reassembly is exercised.
  const payload = new Uint8Array(300_001);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) % 251;
  const parts = [payload.subarray(0, 70_000), payload.subarray(70_000, 200_000), payload.subarray(200_000)];
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const part = parts.shift();
      if (part === undefined) return controller.close();
      await Bun.sleep(5);
      controller.enqueue(part);
    },
  });

  const res = await fetch(`${origin}/api/machines/${MACHINE_ID}/echo/path?x=1`, { method: 'POST', body });
  expect(res.status).toBe(200);
  const received = new Uint8Array(await res.arrayBuffer());
  expect(received.length).toBe(payload.length);
  expect(Buffer.compare(received, payload)).toBe(0);
});

test('a response whose reader stalls holds the machine to its window instead of failing', async () => {
  const { registry, origin, key } = startServer();
  // Twice the default unread limit, so a machine sending freely overflows it during the stall.
  const payload = new Uint8Array(16 * 1024 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 7) % 253;
  await connectMachine(origin, key.key, () => new Response(payload));

  const res = await registry.send(MACHINE_ID, '/download', {});
  const reader = res.body!.getReader();
  const received: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received.push(value);
    if (received.length === 1) await Bun.sleep(500);
  }
  expect(Buffer.compare(Buffer.concat(received), payload)).toBe(0);
});

test('closing the socket mid-SSE ends the response stream without an error', async () => {
  const { origin, key } = startServer();
  const encoder = new TextEncoder();
  const client = await connectMachine(
    origin,
    key.key,
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: one\n\n'));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );

  const res = await fetch(`${origin}/api/machines/${MACHINE_ID}/events`);
  const reader = res.body!.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toBe('data: one\n\n');

  await client.stop();
  // The stream must finish cleanly: a rejected read here is what the browser would surface as a broken response.
  let next = await reader.read();
  while (!next.done) next = await reader.read();
  expect(next.done).toBe(true);
});

test('deleting a key closes its machine with 4001', async () => {
  const { origin, key } = startServer();
  const ws = new WebSocket(tunnelUrl(origin), {
    headers: { authorization: `Bearer ${key.key}`, [MACHINE_ID_HEADER]: MACHINE_ID },
  } as unknown as string[]);
  const closed = Promise.withResolvers<number>();
  ws.addEventListener('close', (event) => closed.resolve(event.code));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('tunnel did not open')), { once: true });
  });

  const res = await fetch(`${origin}/api/keys/${key.id}`, { method: 'DELETE' });
  expect(res.status).toBe(200);
  expect(await closed.promise).toBe(CLOSE_REVOKED);
});

test('the proxy passes neither the browser credentials to a machine nor a machine document to the browser', async () => {
  const { origin, key } = startServer();
  await connectMachine(origin, key.key, (req) =>
    Response.json([...req.headers.keys()].sort(), {
      headers: { 'content-type': 'text/html', location: 'https://evil.example', 'set-cookie': 'a=b', 'x-custom': '1' },
    }),
  );

  const res = await fetch(`${origin}/api/machines/${MACHINE_ID}/status`, {
    headers: {
      cookie: 'session=secret',
      authorization: 'Bearer browser-token',
      'x-forwarded-access-token': 'proxy-token',
      'cf-access-jwt-assertion': 'jwt',
      accept: 'application/json',
    },
  });
  const seenByMachine = (await res.json()) as string[];
  for (const name of ['cookie', 'authorization', 'x-forwarded-access-token', 'cf-access-jwt-assertion']) {
    expect(seenByMachine).not.toContain(name);
  }
  expect(seenByMachine).toContain('accept');

  // Whatever type the machine claims, the browser must treat the answer as inert data on the app's origin.
  expect(res.headers.get('content-security-policy')).toContain('sandbox');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('location')).toBeNull();
  expect(res.headers.get('set-cookie')).toBeNull();
  expect(res.headers.get('x-custom')).toBeNull();
});

test('an HTML preview page may run its scripts, but only sandboxed off the app origin', async () => {
  const { origin, key } = startServer();
  await connectMachine(
    origin,
    key.key,
    () => new Response('<script></script>', { headers: { 'content-type': 'text/html' } }),
  );

  const page = await fetch(`${origin}/api/machines/${MACHINE_ID}/projects/p/files/page/index.html`);
  const pagePolicy = page.headers.get('content-security-policy') ?? '';
  expect(pagePolicy).toStartWith('sandbox ');
  expect(pagePolicy).toContain('allow-scripts');
  expect(pagePolicy).not.toContain('allow-same-origin');
  expect(pagePolicy).not.toContain('allow-top-navigation');

  const other = await fetch(`${origin}/api/machines/${MACHINE_ID}/projects/p/files/raw?path=index.html`);
  expect(other.headers.get('content-security-policy')).not.toContain('allow-scripts');
});

test('browser routes refuse a foreign Host and a cross-site write, and machine-facing paths stay reachable', async () => {
  const db = openDb(':memory:');
  const registry = new TunnelRegistry(authorizeTunnel(db));
  const app = createApp({
    db,
    registry,
    catalog: new ReleaseCatalog(undefined),
    publicUrl: 'https://remote.example.com',
  });
  const call = (path: string, init: RequestInit & { host: string }) =>
    app.fetch(new Request(`http://${init.host}${path}`, { ...init, headers: { host: init.host, ...init.headers } }));

  // A DNS-rebinding page reaches the socket under its own name.
  expect((await call('/api/keys', { host: 'attacker.example:3000' })).status).toBe(421);
  expect((await call('/api/keys', { host: 'remote.example.com' })).status).toBe(200);
  expect((await call('/api/keys', { host: '127.0.0.1:3000' })).status).toBe(200);

  const write = (origin: string) =>
    call('/api/keys', {
      host: 'remote.example.com',
      method: 'POST',
      headers: { origin, 'content-type': 'text/plain' },
      body: JSON.stringify({ name: 'x' }),
    });
  expect((await write('https://attacker.example')).status).toBe(403);
  expect((await write('https://remote.example.com')).status).toBe(200);

  // Machines and curl reach these under whatever name they were given.
  expect((await call('/api/health', { host: 'internal-name:3000' })).status).toBe(200);
});
