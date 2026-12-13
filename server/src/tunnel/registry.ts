import { EventEmitter } from 'node:events';
import { MACHINES_CHANGED } from '@arcremote/shared/api';
import type { Server, ServerWebSocket, WebSocketHandler } from 'bun';
import {
  ARCREMOTE_TARGET_HEADER,
  ARCREMOTE_VERSION_HEADER,
  type ArcremoteTarget,
  isArcremoteTarget,
  isVersionAtLeast,
} from '@arcremote/shared/release';
import {
  CHUNK_MAX,
  CLOSE_CLAIMED,
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  CLOSE_UNAUTHORIZED,
  decodeChunk,
  encodeChunk,
  MACHINE_ID_HEADER,
  MACHINE_ID_RE,
  MACHINE_NAME_HEADER,
  MACHINE_NAME_MAX,
  TUNNEL_CREDIT_SINCE,
  TunnelControl,
} from '@arcremote/shared/tunnel';
import { machineUnavailable } from '../machine-client';

/** Machine id's revocation count at upgrade start; `open` refuses the socket if it has changed. */
export type TunnelSocketData = {
  machineId: string;
  reject: number | null;
  generation: number;
  version: string | null;
  target: ArcremoteTarget | null;
};

export type TunnelAuthorize = (input: {
  key: string;
  machineId: string;
  machineName: string | null;
}) => Promise<{ ok: true } | { ok: false; status: 401 | 403 }>;

export interface TunnelStatus {
  online: boolean;
  connected_at: number | null;
  last_seen_at: number | null;
  version: string | null;
  target: ArcremoteTarget | null;
}

type Seen = Omit<TunnelStatus, 'online' | 'connected_at' | 'last_seen_at'> & {
  connected_at: number;
  last_seen_at: number;
};

const SEND_HIGH_WATER_BYTES = 1024 * 1024;
const BACKPRESSURE_POLL_MS = 10;
const VERSION_MAX = 64;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

type Socket = ServerWebSocket<TunnelSocketData>;

interface Conn {
  ws: Socket;
  machineId: string;
  nextId: number;
  streams: Map<number, Pending>;
  ping: ReturnType<typeof setInterval>;
  /** Whether the machine keeps to a response `window`; one that does not is cancelled once its unread bytes pass the limit. */
  flowControl: boolean;
}

interface Pending {
  id: number;
  state: 'waiting' | 'streaming' | 'done';
  cancelled: boolean;
  sse: boolean;
  /** Response body bytes received from the machine. */
  received: number;
  /** Response body bytes the machine has been allowed, the request's window included. */
  granted: number;
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  detach: () => void;
  stopBody: () => void;
}

function notFound(): Response {
  return Response.json({ code: 'not_found', message: 'Not found' }, { status: 404 });
}

function bearerToken(req: Request): string | null {
  return /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get('authorization') ?? '')?.[1] ?? null;
}

function decodeName(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    const name = decodeURIComponent(raw).trim().slice(0, MACHINE_NAME_MAX);
    return name || null;
  } catch {
    return null;
  }
}

function decodeVersion(raw: string | null): string | null {
  const version = raw?.trim();
  return version && version.length <= VERSION_MAX ? version : null;
}

function decodeTarget(raw: string | null): ArcremoteTarget | null {
  const target = raw?.trim();
  return target && isArcremoteTarget(target) ? target : null;
}

export class TunnelRegistry {
  private readonly authorize: TunnelAuthorize;
  private readonly waitMs: number;
  private readonly pingMs: number;
  private readonly maxBufferBytes: number;
  /** The most response body a flow-controlled machine may have unread on this server, per request. */
  private readonly windowBytes: number;
  private readonly conns = new Map<string, Conn>();
  private readonly bySocket = new Map<Socket, Conn>();
  private readonly seen = new Map<string, Seen>();
  private readonly onConnected: ((machineId: string) => void) | undefined;
  private readonly waiters = new Map<string, Set<(conn: Conn) => void>>();
  // Never pruned: an upgrade in flight compares against it, and an entry is a few bytes.
  private readonly revocations = new Map<string, number>();

  readonly websocket: WebSocketHandler<TunnelSocketData>;
  /** Emits `MACHINES_CHANGED` when a machine connects or disconnects; routes that change machine rows emit it too. */
  readonly changes = new EventEmitter().setMaxListeners(0);

  constructor(
    authorize: TunnelAuthorize,
    opts: {
      waitMs?: number;
      pingMs?: number;
      maxBufferBytes?: number;
      /** Called after a machine's socket is open and routable. */
      onConnected?: (machineId: string) => void;
    } = {},
  ) {
    this.authorize = authorize;
    this.onConnected = opts.onConnected;
    this.waitMs = opts.waitMs ?? 5000;
    this.pingMs = opts.pingMs ?? 20_000;
    this.maxBufferBytes = opts.maxBufferBytes ?? 8_388_608;
    this.windowBytes = Math.max(CHUNK_MAX, Math.floor(this.maxBufferBytes / 2));
    this.websocket = {
      idleTimeout: 60,
      open: (ws) => this.onOpen(ws),
      message: (ws, message) => {
        const conn = this.bySocket.get(ws);
        if (!conn) return;
        if (typeof message === 'string') this.onControl(conn, message);
        else this.onChunk(conn, message);
      },
      close: (ws) => this.onClose(ws),
    };
  }

  async upgrade(req: Request, server: Server<TunnelSocketData>): Promise<Response | undefined> {
    if (req.method !== 'GET' || req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return notFound();
    const key = bearerToken(req);
    const machineId = req.headers.get(MACHINE_ID_HEADER);
    if (!key || !machineId || !MACHINE_ID_RE.test(machineId)) return notFound();
    const machineName = decodeName(req.headers.get(MACHINE_NAME_HEADER));
    const version = decodeVersion(req.headers.get(ARCREMOTE_VERSION_HEADER));
    const target = decodeTarget(req.headers.get(ARCREMOTE_TARGET_HEADER));
    const generation = this.revocations.get(machineId) ?? 0;
    const result = await this.authorize({ key, machineId, machineName });
    const reject = result.ok ? null : result.status === 401 ? CLOSE_UNAUTHORIZED : CLOSE_CLAIMED;
    if (server.upgrade(req, { data: { machineId, reject, generation, version, target } })) return undefined;
    return notFound();
  }

  status(ids: readonly string[]): Map<string, TunnelStatus> {
    const out = new Map<string, TunnelStatus>();
    for (const id of ids) {
      const seen = this.seen.get(id);
      out.set(id, {
        online: this.conns.has(id),
        connected_at: seen?.connected_at ?? null,
        last_seen_at: seen?.last_seen_at ?? null,
        version: seen?.version ?? null,
        target: seen?.target ?? null,
      });
    }
    return out;
  }

  connectedMachineIds(): string[] {
    return [...this.conns.keys()];
  }

  disconnect(ids: readonly string[]): void {
    for (const id of ids) {
      // Bumped even with no connection: an upgrade authorized earlier may still reach `open`.
      this.revocations.set(id, (this.revocations.get(id) ?? 0) + 1);
      const conn = this.conns.get(id);
      if (!conn) continue;
      // Unmapped now so no request is routed to it while the close handshake runs.
      this.conns.delete(id);
      conn.ws.close(CLOSE_REVOKED, 'revoked');
    }
  }

  async send(id: string, path: string, init: RequestInit): Promise<Response> {
    const signal = init.signal ?? null;
    signal?.throwIfAborted();
    const conn = this.conns.get(id) ?? (await this.waitForConn(id, signal));
    if (!conn) return machineUnavailable(new Error(`server-tunnel: machine ${id} is not connected`));
    // An abort between the connect and here would never fire the listener `request` adds.
    signal?.throwIfAborted();
    return this.request(conn, path, init, signal);
  }

  private waitForConn(id: string, signal: AbortSignal | null): Promise<Conn | null> {
    return new Promise<Conn | null>((resolve, reject) => {
      let waiters = this.waiters.get(id);
      if (!waiters) {
        waiters = new Set();
        this.waiters.set(id, waiters);
      }
      const set = waiters;
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        set.delete(onConnect);
        if (set.size === 0 && this.waiters.get(id) === set) this.waiters.delete(id);
      };
      const onConnect = (conn: Conn): void => {
        cleanup();
        resolve(conn);
      };
      const onAbort = (): void => {
        cleanup();
        reject(signal!.reason);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, this.waitMs);
      set.add(onConnect);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private request(conn: Conn, path: string, init: RequestInit, signal: AbortSignal | null): Promise<Response> {
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = [...new Headers(init.headers)];
    // A throwaway Request turns any BodyInit into one byte stream.
    const body =
      init.body == null
        ? null
        : new Request('http://machine', { method: 'POST', body: init.body, duplex: 'half' } as RequestInit).body;
    const id = conn.nextId;
    conn.nextId = (conn.nextId + 1) >>> 0;
    return new Promise<Response>((resolve, reject) => {
      const p: Pending = {
        id,
        state: 'waiting',
        cancelled: false,
        sse: false,
        received: 0,
        granted: this.windowBytes,
        resolve,
        reject,
        controller: null,
        detach: () => {},
        stopBody: () => {},
      };
      if (signal) {
        const onAbort = (): void => this.cancel(conn, p, signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        p.detach = () => signal.removeEventListener('abort', onAbort);
      }
      conn.streams.set(id, p);
      const window = conn.flowControl ? this.windowBytes : undefined;
      this.sendControl(conn, { t: 'req', id, method, path, headers, window });
      void this.pumpBody(conn, p, body);
    });
  }

  private async pumpBody(conn: Conn, p: Pending, body: ReadableStream<Uint8Array> | null): Promise<void> {
    if (body) {
      const reader = body.getReader();
      p.stopBody = () => void reader.cancel().catch(() => {});
      // A function so TypeScript does not keep the narrowing of `p.state` across awaits.
      const stopped = (): boolean => p.state === 'done' || conn.ws.readyState !== WebSocket.OPEN;
      try {
        outer: for (;;) {
          const { done, value } = await reader.read();
          if (done || stopped()) break;
          for (let off = 0; off < value.byteLength; off += CHUNK_MAX) {
            while (conn.ws.getBufferedAmount() > SEND_HIGH_WATER_BYTES && !stopped())
              await Bun.sleep(BACKPRESSURE_POLL_MS);
            if (stopped()) break outer;
            conn.ws.send(encodeChunk(p.id, value.subarray(off, off + CHUNK_MAX)));
          }
        }
      } catch (err) {
        if (p.state !== 'done') {
          this.cancel(conn, p, err);
          return;
        }
      }
    }
    // Sent even when the response already ended: the machine keeps the request until it sees `end`.
    if (!p.cancelled) this.sendControl(conn, { t: 'end', id: p.id });
  }

  private finish(conn: Conn, p: Pending, cancel: boolean): boolean {
    if (p.state === 'done') return false;
    p.state = 'done';
    p.cancelled = cancel;
    if (conn.streams.get(p.id) === p) conn.streams.delete(p.id);
    p.detach();
    p.stopBody();
    if (cancel) this.sendControl(conn, { t: 'cancel', id: p.id });
    return true;
  }

  private cancel(conn: Conn, p: Pending, reason: unknown): void {
    const state = p.state;
    if (!this.finish(conn, p, true)) return;
    if (state === 'waiting') p.reject(reason);
    else this.errorStream(p, reason);
  }

  private closeStream(p: Pending): void {
    try {
      p.controller?.close();
    } catch {
      // the stream was errored or cancelled meanwhile
    }
  }

  private errorStream(p: Pending, reason: unknown): void {
    try {
      p.controller?.error(reason);
    } catch {
      // the stream is already closed or cancelled
    }
  }

  private onOpen(ws: Socket): void {
    const { machineId, reject, generation, version, target } = ws.data;
    if (reject !== null) {
      ws.close(reject, reject === CLOSE_UNAUTHORIZED ? 'unauthorized' : 'machine_claimed');
      return;
    }
    if (generation !== (this.revocations.get(machineId) ?? 0)) {
      ws.close(CLOSE_REVOKED, 'revoked');
      return;
    }
    const conn: Conn = {
      ws,
      machineId,
      nextId: 0,
      streams: new Map(),
      ping: setInterval(() => this.sendControl(conn, { t: 'ping' }), this.pingMs),
      flowControl: version !== null && isVersionAtLeast(version, TUNNEL_CREDIT_SINCE),
    };
    const previous = this.conns.get(machineId);
    this.conns.set(machineId, conn);
    this.bySocket.set(ws, conn);
    const now = Date.now();
    // The handshake itself proves the machine was seen; `null` is kept for "never connected".
    this.seen.set(machineId, { connected_at: now, last_seen_at: now, version, target });
    if (previous) previous.ws.close(CLOSE_REPLACED, 'replaced');
    const waiters = this.waiters.get(machineId);
    if (waiters) for (const waiter of [...waiters]) waiter(conn);
    this.onConnected?.(machineId);
    this.changes.emit(MACHINES_CHANGED);
  }

  private onClose(ws: Socket): void {
    const conn = this.bySocket.get(ws);
    if (!conn) return;
    this.bySocket.delete(ws);
    clearInterval(conn.ping);
    // A replacement may already own the ID; only this socket's own entry goes.
    if (this.conns.get(conn.machineId) === conn) this.conns.delete(conn.machineId);
    this.changes.emit(MACHINES_CHANGED);
    const streams = [...conn.streams.values()];
    conn.streams.clear();
    if (streams.length > 0) console.warn(`tunnel ${conn.machineId}: closed with ${streams.length} open request(s)`);
    for (const p of streams) {
      const state = p.state;
      if (!this.finish(conn, p, false)) continue;
      if (state === 'waiting') p.resolve(machineUnavailable(new Error('server-tunnel: machine tunnel closed')));
      // EventSource reconnects with Last-Event-ID; any other body must error so a truncation is not read as complete.
      else if (p.sse) this.closeStream(p);
      else this.errorStream(p, new Error('server-tunnel: machine tunnel closed'));
    }
  }

  private onControl(conn: Conn, text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      console.warn(`tunnel ${conn.machineId}: dropped malformed frame (invalid JSON)`);
      return;
    }
    const result = TunnelControl.safeParse(parsed);
    if (!result.success) {
      console.warn(`tunnel ${conn.machineId}: dropped malformed frame (unknown control message)`);
      return;
    }
    const msg = result.data;
    switch (msg.t) {
      case 'pong': {
        const seen = this.seen.get(conn.machineId);
        if (seen && this.conns.get(conn.machineId) === conn) seen.last_seen_at = Date.now();
        return;
      }
      case 'res':
        this.onResponse(conn, msg);
        return;
      case 'end': {
        const p = conn.streams.get(msg.id);
        if (!p) {
          console.warn(`tunnel ${conn.machineId}: dropped end for unknown id ${msg.id}`);
          return;
        }
        const state = p.state;
        this.finish(conn, p, false);
        if (state === 'waiting') {
          p.resolve(machineUnavailable(new Error('server-tunnel: machine ended the request without a response')));
          return;
        }
        this.closeStream(p);
        return;
      }
      case 'error': {
        const p = conn.streams.get(msg.id);
        if (!p) {
          console.warn(`tunnel ${conn.machineId}: dropped error for unknown id ${msg.id}`);
          return;
        }
        const state = p.state;
        this.finish(conn, p, false);
        if (state === 'waiting') p.resolve(machineUnavailable(new Error(msg.message)));
        else this.errorStream(p, new Error(msg.message));
        return;
      }
      default:
        console.warn(`tunnel ${conn.machineId}: dropped unexpected control message ${msg.t}`);
    }
  }

  private onResponse(conn: Conn, msg: Extract<TunnelControl, { t: 'res' }>): void {
    const p = conn.streams.get(msg.id);
    if (p?.state !== 'waiting') {
      console.warn(`tunnel ${conn.machineId}: dropped res for unknown id ${msg.id}`);
      return;
    }
    let res: Response;
    try {
      if (NULL_BODY_STATUSES.has(msg.status)) {
        res = new Response(null, { status: msg.status, headers: msg.headers });
      } else {
        const body = new ReadableStream<Uint8Array>(
          {
            start: (controller) => {
              p.controller = controller;
            },
            // Called as the reader takes chunks: credit tops the machine back up to a full window of unread bytes, in batches.
            pull: (controller) => {
              if (p.state !== 'streaming' || !conn.flowControl || p.sse) return;
              const consumed = p.received - (this.windowBytes - (controller.desiredSize ?? 0));
              const bytes = consumed + this.windowBytes - p.granted;
              if (bytes < this.windowBytes / 4) return;
              p.granted += bytes;
              this.sendControl(conn, { t: 'credit', id: p.id, bytes });
            },
            cancel: () => {
              this.finish(conn, p, true);
            },
          },
          new ByteLengthQueuingStrategy({ highWaterMark: this.windowBytes }),
        );
        res = new Response(body, { status: msg.status, headers: msg.headers });
      }
    } catch (err) {
      this.finish(conn, p, true);
      p.resolve(machineUnavailable(err));
      return;
    }
    p.state = 'streaming';
    p.sse = res.headers.get('content-type')?.startsWith('text/event-stream') ?? false;
    p.resolve(res);
  }

  private onChunk(conn: Conn, data: Uint8Array): void {
    let chunk: { id: number; bytes: Uint8Array };
    try {
      chunk = decodeChunk(data);
    } catch (err) {
      console.warn(`tunnel ${conn.machineId}: dropped malformed frame (${(err as Error).message})`);
      return;
    }
    const p = conn.streams.get(chunk.id);
    if (p?.state !== 'streaming' || !p.controller) {
      console.warn(`tunnel ${conn.machineId}: dropped body chunk for unknown id ${chunk.id}`);
      return;
    }
    // Copy: the frame buffer is not ours to keep after this handler returns.
    p.controller.enqueue(chunk.bytes.slice());
    p.received += chunk.bytes.byteLength;
    // Reached only by a machine without flow control, or an event stream, which is cancelled so the browser reconnects with Last-Event-ID.
    if (this.windowBytes - (p.controller.desiredSize ?? 0) > this.maxBufferBytes)
      this.cancel(conn, p, new Error(`server-tunnel: machine response exceeded ${this.maxBufferBytes} unread bytes`));
  }

  private sendControl(conn: Conn, msg: TunnelControl): void {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(msg));
  }
}
