import {
  CHUNK_MAX,
  CLOSE_CLAIMED,
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  CLOSE_UNAUTHORIZED,
  decodeChunk,
  encodeChunk,
  MACHINE_ID_HEADER,
  MACHINE_NAME_HEADER,
  TunnelControl,
  tunnelUrl,
} from '@arcremote/shared/tunnel';
import { ARCREMOTE_TARGET_HEADER, ARCREMOTE_VERSION_HEADER } from '@arcremote/shared/release';

export interface TimerHandle {
  cancel(): void;
}

/** The time source; tests replace it to drive the watchdog and the backoff. */
export interface TunnelClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
}

const realClock: TunnelClock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const t = globalThis.setTimeout(fn, Math.max(0, ms));
    return { cancel: () => globalThis.clearTimeout(t) };
  },
};

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 30_000;
export const WATCHDOG_MS = 60_000;
export const UNREACHABLE_WARN_MS = 30_000;
const SEND_HIGH_WATER_BYTES = 1024 * 1024;
const BACKPRESSURE_POLL_MS = 10;
// Client-initiated close codes must be 1000 or 3000-4999; 4408 mirrors HTTP 408 (silent server).
const CLOSE_WATCHDOG = 4408;
const STOP_CLOSE_TIMEOUT_MS = 5000;
// The server accepts the upgrade then closes with these; keep backing off, never redial at once.
const REFUSED_CLOSES = new Set([CLOSE_REPLACED, CLOSE_REVOKED, CLOSE_UNAUTHORIZED, CLOSE_CLAIMED]);

export interface TunnelClientOptions {
  /** Origin of the server. */
  url: string;
  key: string;
  machineId: string;
  machineName?: string;
  version: string;
  target: string;
  fetch: (req: Request) => Response | Promise<Response>;
  clock?: TunnelClock;
  rand?: () => number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  /** Called on every successful connect, including reconnects. */
  onConnected?: () => void;
}

interface Inflight {
  controller: AbortController;
  body: ReadableStreamDefaultController<Uint8Array> | null;
  reader: { cancel(): Promise<void> } | null;
  requestEnded: boolean;
  responseEnded: boolean;
  /** Response body bytes the server still accepts; null sends freely, as to a server without flow control. */
  credit: number | null;
}

export class TunnelClient {
  private readonly opts: TunnelClientOptions;
  private readonly log: (msg: string) => void;
  private readonly warn: (msg: string) => void;
  private readonly clock: TunnelClock;
  private readonly rand: () => number;
  private ws: WebSocket | null = null;
  private stopped = true;
  private delay = RECONNECT_BASE_MS;
  private everConnected = false;
  // Start of the current outage (startup or a drop); null while connected.
  private downSince: number | null = null;
  private downLogged = false;
  private unreachableWarned = false;
  // The server opens then closes a refused machine; that open is no recovery.
  private lastCloseRefused = false;
  private retryTimer: TimerHandle | null = null;
  private watchdog: TimerHandle | null = null;
  private inflight = new Map<number, Inflight>();

  constructor(opts: TunnelClientOptions) {
    this.opts = opts;
    this.log = opts.log ?? ((msg) => console.info(msg));
    this.warn = opts.warn ?? ((msg) => console.warn(msg));
    this.clock = opts.clock ?? realClock;
    this.rand = opts.rand ?? Math.random;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.everConnected = false;
    this.lastCloseRefused = false;
    this.downSince = this.clock.now();
    this.downLogged = false;
    this.unreachableWarned = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.retryTimer?.cancel();
    this.retryTimer = null;
    this.watchdog?.cancel();
    this.watchdog = null;
    this.abortAll();
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      // A peer that never answers the close handshake must not hang the shutdown.
      const timer = setTimeout(resolve, STOP_CLOSE_TIMEOUT_MS);
      ws.addEventListener(
        'close',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.close(1000, 'arcremote stopping');
    });
  }

  private connect(): void {
    const { url, key, machineId, machineName } = this.opts;
    const target = tunnelUrl(url);
    const headers: Record<string, string> = {
      authorization: `Bearer ${key}`,
      [MACHINE_ID_HEADER]: machineId,
      [ARCREMOTE_VERSION_HEADER]: this.opts.version,
      [ARCREMOTE_TARGET_HEADER]: this.opts.target,
    };
    if (machineName) headers[MACHINE_NAME_HEADER] = encodeURIComponent(machineName);
    const ws = new WebSocket(target, { headers });
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    let opened = false;
    // Bun fires both `error` and `close` for a failed upgrade; one retry per attempt.
    let retried = false;
    const retry = (): number | null => {
      if (retried || this.stopped) return null;
      retried = true;
      const ms = this.nextDelay();
      this.retryTimer = this.clock.setTimeout(() => {
        this.retryTimer = null;
        if (!this.stopped) this.connect();
      }, ms);
      return ms;
    };
    const connectFailed = (reason: string): void => {
      if (retry() === null) return;
      const downFor = this.clock.now() - (this.downSince ?? this.clock.now());
      if (!this.downLogged) {
        this.downLogged = true;
        this.log(`tunnel: waiting for server at ${target} (${reason})`);
      } else if (!this.unreachableWarned && downFor >= UNREACHABLE_WARN_MS) {
        this.unreachableWarned = true;
        this.warn(`tunnel: server unreachable for ${seconds(downFor)}s (${reason}), still retrying`);
      }
    };

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      opened = true;
      if (this.everConnected && this.downSince !== null && !this.lastCloseRefused) {
        this.log(`tunnel: reconnected to ${target} after ${seconds(this.clock.now() - this.downSince)}s`);
      } else {
        this.log(`tunnel: connected to ${target} as ${machineId}`);
      }
      this.everConnected = true;
      this.downSince = null;
      this.downLogged = false;
      this.unreachableWarned = false;
      this.armWatchdog(ws);
      this.opts.onConnected?.();
    });
    ws.addEventListener('message', (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      this.armWatchdog(ws);
      if (typeof ev.data === 'string') this.onControl(ws, ev.data);
      else this.onChunk(ev.data as ArrayBuffer);
    });
    ws.addEventListener('error', (ev) => {
      if (opened) return;
      // Bun prefixes the URL, which the log line already carries.
      const message = ((ev as ErrorEvent).message || 'websocket error').replace(
        /^WebSocket connection to '[^']*' failed: /,
        '',
      );
      connectFailed(message);
    });
    ws.addEventListener('close', (ev: CloseEvent) => {
      if (this.ws === ws) {
        this.ws = null;
        this.watchdog?.cancel();
        this.watchdog = null;
        this.abortAll();
      }
      const detail = [String(ev.code), ev.reason].filter(Boolean).join(' ');
      if (!opened) {
        connectFailed(detail);
        return;
      }
      const refused = REFUSED_CLOSES.has(ev.code);
      this.lastCloseRefused = refused;
      if (!refused) this.delay = RECONNECT_BASE_MS;
      const ms = retry();
      if (ms === null) return;
      this.downSince ??= this.clock.now();
      this.downLogged = true;
      if (!refused) this.log(`tunnel: lost connection (${detail}), reconnecting`);
      else {
        const kind = ev.code === CLOSE_UNAUTHORIZED || ev.code === CLOSE_CLAIMED ? 'rejected' : 'disconnected';
        this.warn(`tunnel: ${kind} (${detail}), retry in ${seconds(ms)}s`);
      }
    });
  }

  private nextDelay(): number {
    const ms = this.delay * (0.8 + 0.4 * this.rand());
    this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS);
    return ms;
  }

  private armWatchdog(ws: WebSocket): void {
    this.watchdog?.cancel();
    this.watchdog = this.clock.setTimeout(() => {
      this.watchdog = null;
      if (this.ws === ws) ws.close(CLOSE_WATCHDOG, 'no frame from server');
    }, WATCHDOG_MS);
  }

  private onControl(ws: WebSocket, text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.log('tunnel: dropped malformed frame (invalid JSON)');
      return;
    }
    const result = TunnelControl.safeParse(parsed);
    if (!result.success) {
      this.log('tunnel: dropped malformed frame (unknown control message)');
      return;
    }
    const msg = result.data;
    switch (msg.t) {
      case 'ping':
        this.sendControl(ws, { t: 'pong' });
        return;
      case 'req':
        this.onRequest(ws, msg);
        return;
      case 'end': {
        const entry = this.inflight.get(msg.id);
        if (!entry || entry.requestEnded) {
          this.log(`tunnel: dropped end for unknown id ${msg.id}`);
          return;
        }
        entry.requestEnded = true;
        try {
          entry.body?.close();
        } catch {
          // the handler cancelled the request body already
        }
        this.release(msg.id, entry);
        return;
      }
      case 'cancel': {
        const entry = this.inflight.get(msg.id);
        if (!entry) {
          this.log(`tunnel: dropped cancel for unknown id ${msg.id}`);
          return;
        }
        this.inflight.delete(msg.id);
        this.abort(entry);
        return;
      }
      case 'credit': {
        // A credit can cross a response that just ended; there is nothing left to send.
        const entry = this.inflight.get(msg.id);
        if (entry && entry.credit !== null) entry.credit += msg.bytes;
        return;
      }
      default:
        this.log(`tunnel: dropped unexpected control message ${msg.t}`);
    }
  }

  private onChunk(data: ArrayBuffer): void {
    let chunk: { id: number; bytes: Uint8Array };
    try {
      chunk = decodeChunk(data);
    } catch (err) {
      this.log(`tunnel: dropped malformed frame (${(err as Error).message})`);
      return;
    }
    const entry = this.inflight.get(chunk.id);
    if (!entry?.body || entry.requestEnded) {
      this.log(`tunnel: dropped body chunk for unknown id ${chunk.id}`);
      return;
    }
    try {
      // Copy: the frame buffer is not ours to keep once the handler holds it.
      entry.body.enqueue(chunk.bytes.slice());
    } catch {
      // the handler cancelled the request body; later chunks have nowhere to go
    }
  }

  private onRequest(ws: WebSocket, msg: Extract<TunnelControl, { t: 'req' }>): void {
    if (this.inflight.has(msg.id)) {
      this.log(`tunnel: dropped req with duplicate id ${msg.id}`);
      return;
    }
    const method = msg.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const entry: Inflight = {
      controller: new AbortController(),
      body: null,
      reader: null,
      requestEnded: false,
      responseEnded: false,
      credit: msg.window ?? null,
    };
    const body = hasBody
      ? new ReadableStream<Uint8Array>({
          start(controller) {
            entry.body = controller;
          },
        })
      : undefined;
    let request: Request;
    try {
      // `duplex: 'half'` is required by the fetch spec for a stream body.
      request = new Request(`http://arcremote${msg.path}`, {
        method,
        headers: msg.headers,
        body,
        signal: entry.controller.signal,
        duplex: 'half',
      } as RequestInit);
    } catch (err) {
      this.sendControl(ws, { t: 'error', id: msg.id, message: (err as Error).message });
      return;
    }
    this.inflight.set(msg.id, entry);
    void this.serve(ws, msg.id, entry, request);
  }

  private async serve(ws: WebSocket, id: number, entry: Inflight, request: Request): Promise<void> {
    const signal = entry.controller.signal;
    try {
      const res = await this.opts.fetch(request);
      if (signal.aborted) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      this.sendControl(ws, { t: 'res', id, status: res.status, headers: [...res.headers] });
      // The server never holds an event stream back, so neither does this side.
      if (res.headers.get('content-type')?.startsWith('text/event-stream')) entry.credit = null;
      if (res.body) {
        const reader = res.body.getReader();
        entry.reader = reader;
        for (;;) {
          const { done, value } = await reader.read();
          if (done || signal.aborted) break;
          for (let off = 0; off < value.byteLength; off += CHUNK_MAX) {
            const piece = value.subarray(off, off + CHUNK_MAX);
            while (
              (ws.bufferedAmount > SEND_HIGH_WATER_BYTES ||
                (entry.credit !== null && entry.credit < piece.byteLength)) &&
              ws.readyState === WebSocket.OPEN &&
              !signal.aborted
            )
              await Bun.sleep(BACKPRESSURE_POLL_MS);
            if (signal.aborted || ws.readyState !== WebSocket.OPEN) return;
            if (entry.credit !== null) entry.credit -= piece.byteLength;
            ws.send(encodeChunk(id, piece));
          }
        }
      }
      if (!signal.aborted) this.sendControl(ws, { t: 'end', id });
    } catch (err) {
      if (!signal.aborted)
        this.sendControl(ws, { t: 'error', id, message: err instanceof Error ? err.message : String(err) });
    } finally {
      entry.responseEnded = true;
      this.release(id, entry);
    }
  }

  /** Forgets `id` once both directions are done; a late server `end` must still find it. */
  private release(id: number, entry: Inflight): void {
    if (entry.requestEnded && entry.responseEnded && this.inflight.get(id) === entry) this.inflight.delete(id);
  }

  private abort(entry: Inflight): void {
    entry.controller.abort();
    entry.reader?.cancel().catch(() => {});
    try {
      entry.body?.error(new Error('arcremote-tunnel: request aborted'));
    } catch {
      // body already closed
    }
  }

  private abortAll(): void {
    const entries = [...this.inflight.values()];
    this.inflight.clear();
    for (const entry of entries) this.abort(entry);
  }

  private sendControl(ws: WebSocket, msg: TunnelControl): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(1);
}
