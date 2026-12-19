import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { LogEvent, LogEventBody } from '@arcremote/shared/events';

export type LogListener = (event: LogEvent) => void;

function isStreamEvent(event: LogEvent): event is LogEvent & { type: 'sdk' } {
  return event.type === 'sdk' && event.message.type === 'stream_event';
}

export class SessionLog {
  readonly epoch: string = crypto.randomUUID();
  /** Called when the last subscriber leaves; the manager uses it to drop the log of a session that is not live. */
  onEmpty: (() => void) | undefined;
  private events: LogEvent[] = [];
  private seq = 0;
  // Each listener with the callback that ends its stream when the log is closed.
  private readonly listeners = new Map<LogListener, (() => void) | undefined>();
  private subscriptionAt = Date.now();
  private ended = false;
  // Array index below which no `stream_event` is stored, so coalescing never rescans the session's history.
  private streamFloor = 0;

  get lastSeq(): number {
    return this.seq;
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  /** When a subscriber last joined or left; the idle close counts from it. */
  get lastSubscriptionAt(): number {
    return this.subscriptionAt;
  }

  /** True once `close()` ran: the log is replaced and a stream must end instead of waiting on it. */
  get closed(): boolean {
    return this.ended;
  }

  append(body: LogEventBody): LogEvent {
    const event = { seq: ++this.seq, ...body } as LogEvent;
    this.events.push(event);
    // A snapshot, so a listener that unsubscribes during delivery does not skip its neighbour.
    for (const listener of [...this.listeners.keys()]) listener(event);
    return event;
  }

  /** Drops the stream events an `assistant` or `result` message makes redundant; only later replays see the difference. */
  coalesce(message: SDKMessage): void {
    if (message.type === 'result') {
      this.removeStreamEvents(() => true);
      return;
    }
    if (message.type !== 'assistant') return;
    const scope = message.parent_tool_use_id ?? null;
    let cutoff = 0;
    for (let i = this.events.length - 1; i >= this.streamFloor; i--) {
      const event = this.events[i];
      if (event === undefined || !isStreamEvent(event)) continue;
      const inner = event.message;
      if (inner.type !== 'stream_event' || (inner.parent_tool_use_id ?? null) !== scope) continue;
      if (inner.event.type === 'content_block_stop') {
        cutoff = event.seq;
        break;
      }
    }
    if (cutoff === 0) return;
    this.removeStreamEvents((event, parent) => parent === scope && event.seq <= cutoff);
  }

  private removeStreamEvents(remove: (event: LogEvent, parent: string | null) => boolean): void {
    let w = this.streamFloor;
    let floor = -1;
    for (let i = this.streamFloor; i < this.events.length; i++) {
      const event = this.events[i];
      if (event === undefined) continue;
      if (isStreamEvent(event)) {
        const inner = event.message;
        const parent = inner.type === 'stream_event' ? (inner.parent_tool_use_id ?? null) : null;
        if (remove(event, parent)) continue;
        if (floor === -1) floor = w;
      }
      this.events[w++] = event;
    }
    this.events.length = w;
    this.streamFloor = floor === -1 ? w : floor;
  }

  // Must keep returning a copy: `removeStreamEvents` compacts `events` in place and `sse.ts` keeps the result as its backlog.
  /** The stored events with a larger `seq`, oldest first. */
  since(seq: number): LogEvent[] {
    let low = 0;
    let high = this.events.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const event = this.events[mid];
      if (event !== undefined && event.seq <= seq) low = mid + 1;
      else high = mid;
    }
    return this.events.slice(low);
  }

  /** `onClose` is called when the log is closed under the subscriber, which must then end its stream. */
  subscribe(listener: LogListener, onClose?: () => void): () => void {
    this.listeners.set(listener, onClose);
    this.subscriptionAt = Date.now();
    return () => {
      if (!this.listeners.delete(listener)) return;
      this.subscriptionAt = Date.now();
      if (this.listeners.size === 0) this.onEmpty?.();
    };
  }

  /** Ends every subscriber's stream; they reconnect and are given the log that replaced this one. */
  close(): void {
    this.ended = true;
    this.onEmpty = undefined;
    // Emptied before the callbacks run, so the `unsubscribe` each of them calls finds nothing left to do.
    const closers = [...this.listeners.values()];
    this.listeners.clear();
    for (const onClose of closers) onClose?.();
  }
}
