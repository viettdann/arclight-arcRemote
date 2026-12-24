import { FILE_PAGE_SANDBOX } from '@arcremote/shared/api';

// ROUTES.machine.filePage: an HTML preview runs its own scripts, still sandboxed off the app's origin even when opened on its own.
const FILE_PAGE_PATH = /^\/projects\/[^/]+\/files\/page\//;

const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'cache-control',
  'content-length',
  'content-type',
  'last-event-id',
  'user-agent',
];

const FORWARDED_RESPONSE_HEADERS = [
  'cache-control',
  'content-disposition',
  'content-length',
  'content-type',
  'x-accel-buffering',
];

export type MachineSend = (path: string, init: RequestInit & { duplex?: 'half' }) => Promise<Response>;

export interface MachineClient {
  /** Requests and responses pass streamed, never buffered. */
  forward(req: Request, path: string): Promise<Response>;
}

export function machineUnavailable(err: unknown): Response {
  const message = err instanceof Error ? err.message : String(err);
  return Response.json({ code: 'machine_unavailable', message }, { status: 502 });
}

export function createMachineClient(send: MachineSend): MachineClient {
  return {
    async forward(req, path) {
      const search = new URL(req.url).search;
      // An allowlist, not a denylist: whatever the reverse proxy adds to authenticate the browser (cookies, tokens, identity headers) must never reach a machine.
      const headers = new Headers();
      for (const name of FORWARDED_REQUEST_HEADERS) {
        const value = req.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;
      try {
        const res = await send(`${path}${search}`, {
          method: req.method,
          headers,
          body: hasBody ? req.body : undefined,
          duplex: hasBody ? 'half' : undefined,
          signal: req.signal,
        });
        // A machine's answer is served from the app's origin, so it gets no say over how the browser treats it: data only, never a document that can run script as the app.
        const out = new Headers();
        for (const name of FORWARDED_RESPONSE_HEADERS) {
          const value = res.headers.get(name);
          if (value !== null) out.set(name, value);
        }
        out.set(
          'content-security-policy',
          FILE_PAGE_PATH.test(path) ? `sandbox ${FILE_PAGE_SANDBOX}` : "sandbox; default-src 'none'",
        );
        out.set('x-content-type-options', 'nosniff');
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
      } catch (err) {
        return machineUnavailable(err);
      }
    },
  };
}
