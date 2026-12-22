import type { SDKCompactBoundaryMessage, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { LogEvent, LogEventBody } from '@arcremote/shared/events';

export type LogListener = (event: LogEvent) => void;

function isStreamEvent(event: LogEvent): event is LogEvent & { type: 'sdk' } {
  return event.type === 'sdk' && event.message.type === 'stream_event';
}

type Loose = Record<string, unknown>;

function messageOf(event: LogEvent): Loose | undefined {
  return event.type === 'sdk' || event.type === 'history' ? (event.message as unknown as Loose) : undefined;
}

const LATEST_ONLY = new Set<unknown>([
  'init',
  'commands_changed',
  'session_state_changed',
  'background_tasks_changed',
] satisfies Extract<SDKMessage, { type: 'system' }>['subtype'][]);
const STATUS_SETTINGS = ['permissionMode', 'model', 'effort', 'defaultEffort'];

// Names the session state an event sets, which only the newest event of that name still decides; undefined for one that sets none.
function stateKey(event: LogEvent): string | undefined {
  if (event.type === 'capabilities') return event.type;
  const message = messageOf(event);
  if (message?.type !== 'system') return undefined;
  if (LATEST_ONLY.has(message.subtype)) return String(message.subtype);
  if (message.subtype !== 'status') return undefined;
  const settings = STATUS_SETTINGS.filter((field) => message[field] !== undefined);
  return settings.length > 0 ? `status:${settings.join()}` : undefined;
}

/** Of the events before a cut, those a replay starting there still needs: `state`, and `transcript`, the messages `kept` or still unanswered. */
function carriedOver(
  events: LogEvent[],
  kept: ReadonlySet<unknown>,
  after: readonly LogEvent[] = [],
): { state: LogEvent[]; transcript: LogEvent[] } {
  const latest = new Map<string, LogEvent>();
  const open = new Set<string>();
  const answered = new Set<unknown>();
  let liveTasks = new Set<unknown>();
  for (const event of events) {
    const key = stateKey(event);
    if (key !== undefined) latest.set(key, event);
    if (event.type === 'request') open.add(event.request.requestId);
    else if (event.type === 'request_resolved') open.delete(event.requestId);
    const message = messageOf(event);
    if (message === undefined) continue;
    // `init` names a send too, but `/compact` gets one before its own boundary and is stored after it.
    if ((message.type === 'assistant' || message.type === 'result') && Array.isArray(message.user_message_uuids)) {
      for (const uuid of message.user_message_uuids) answered.add(uuid);
    }
    if (message.subtype === 'background_tasks_changed' && Array.isArray(message.tasks)) {
      liveTasks = new Set(message.tasks.map((task: Loose) => task.task_id));
    }
  }

  // Tasks the events after the cut still speak of, by their own id or by the call whose subagent is talking.
  const spoken = new Set<unknown>();
  for (const event of after) {
    const message = messageOf(event);
    for (const id of [message?.task_id, message?.parent_tool_use_id]) if (id != null) spoken.add(id);
  }
  const callOf = new Map<unknown, unknown>();
  for (const event of events) {
    const message = messageOf(event);
    if (message?.task_id !== undefined && message.tool_use_id !== undefined) {
      callOf.set(message.task_id, message.tool_use_id);
    }
  }

  const state: LogEvent[] = [];
  const transcript: LogEvent[] = [];
  for (const event of events) {
    const message = messageOf(event);
    const key = stateKey(event);
    if (key !== undefined) {
      if (latest.get(key) === event) state.push(event);
    } else if (event.type === 'request') {
      if (open.has(event.request.requestId)) state.push(event);
    } else if (message?.type === 'system' && message.task_id !== undefined) {
      // A finished task comes back with the stretch its call is in; one no call started has no other place.
      const id = message.task_id;
      const call = callOf.get(id);
      if (liveTasks.has(id) || call === undefined || spoken.has(id) || spoken.has(call)) state.push(event);
    } else if (message?.type === 'user' || message?.type === 'assistant') {
      const origin = message.origin as { kind?: unknown } | undefined;
      const waiting = event.type === 'sdk' && origin?.kind === 'human' && !answered.has(message.uuid);
      if (kept.has(message.uuid) || waiting) transcript.push(event);
    }
  }
  return { state, transcript };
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
  private resumeFloor = 0;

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

  /** False for a cursor from before the last compaction, whose later events are gone, and for one that has received no event yet. */
  canResume(seq: number): boolean {
    return seq > 0 && seq >= this.resumeFloor;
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

  /** Makes the log start at `boundary`, its newest event, as one read back from disk does; only later replays see the difference. */
  startAtCompaction(boundary: SDKCompactBoundaryMessage): void {
    const marker = this.events.pop();
    if (marker === undefined) return;
    const { state, transcript } = carriedOver(
      this.events,
      new Set(boundary.compact_metadata.preserved_messages?.uuids),
    );
    const events = [...state, marker, ...transcript];
    // Renumbered to end at the boundary's own seq, so a viewer that has received it resumes from there and none of these repeat.
    const first = this.seq - events.length + 1;
    this.events = events.map((event, i) => ({ ...event, seq: first + i }));
    this.streamFloor = 0;
    this.resumeFloor = this.seq;
  }

  /** The newest events within about `budget` bytes as `sizeOf` counts them, and the session state set before them; null when little would be left out. */
  tail(budget: number, sizeOf: (event: LogEvent) => number): { state: LogEvent[]; events: LogEvent[] } | null {
    // Where each scope's newest API message starts, and every place on the main thread where one does.
    const newest = new Map<unknown, { id: unknown; at: number }>();
    const cuts: { at: number; ownRow: boolean }[] = [];
    // Whether the main thread's last block was prose: the viewer folds a run of tool calls into one row, which prose ends.
    let prose = false;
    const streaming = new Set<unknown>([null]);
    let last = this.events.length;
    this.events.forEach((event, at) => {
      const message = messageOf(event);
      const scope = message?.parent_tool_use_id ?? null;
      if (message?.type === 'stream_event') {
        streaming.add(scope);
        last = Math.min(last, at);
      }
      if (message?.type === 'user' && scope === null) {
        const { content } = message.message as { content?: unknown };
        if (!Array.isArray(content) || !content.some((block) => block?.type === 'tool_result')) prose = true;
      }
      if (message?.type !== 'assistant') return;
      const inner = message.message as { id?: unknown; content?: unknown };
      const content = Array.isArray(inner.content) ? inner.content : [];
      if (newest.get(scope)?.id !== inner.id) {
        newest.set(scope, { id: inner.id, at });
        // Events up to `resumeFloor` were renumbered, so a cut there could be mistaken for one made before the compaction.
        if (scope === null && event.seq > this.resumeFloor) {
          cuts.push({ at, ownRow: prose || content[0]?.type === 'text' });
        }
      }
      if (scope === null && content.length > 0) prose = content.at(-1)?.type === 'text';
    });
    // A cut inside a message still arriving would strand its drafts.
    for (const scope of streaming) last = Math.min(last, newest.get(scope)?.at ?? last);

    let size = 0;
    let within = this.events.length;
    let near = this.events.length;
    while (near > 0 && size < budget * 2) {
      const event = this.events[--near];
      if (event !== undefined) size += sizeOf(event);
      if (size <= budget) within = near;
    }
    if (size < budget * 2) return null;
    const allowed = cuts.filter((cut) => cut.at <= last);
    const fitting = allowed.filter((cut) => cut.at >= within);
    // A cut inside a row would have the viewer replace that row, and lose its place, once the earlier events arrive.
    const chosen =
      fitting.find((cut) => cut.ownRow) ??
      allowed.findLast((cut) => cut.ownRow && cut.at >= near) ??
      fitting[0] ??
      allowed.at(-1);
    const cut = chosen?.at ?? 0;
    if (cut === 0) return null;
    const events = this.events.slice(cut);
    return { state: carriedOver(this.events.slice(0, cut), new Set(), events).state, events };
  }

  /** The stored message with this uuid. */
  message(uuid: string): unknown {
    for (const event of this.events) {
      const message = messageOf(event);
      if (message?.uuid === uuid) return message;
    }
    return undefined;
  }

  /** Every stored event before `seq`, or null when a compaction has dropped them since `seq` was handed out by `tail`. */
  before(seq: number): LogEvent[] | null {
    if (seq <= this.resumeFloor) return null;
    return this.events.filter((event) => event.seq < seq);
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
