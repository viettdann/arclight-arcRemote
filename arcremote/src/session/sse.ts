import { LAST_EVENT_ID_PARAM, STREAM_PING, STREAM_RETRY_MS } from '@arcremote/shared/api';
import { formatEventId, type LogEvent, parseEventId } from '@arcremote/shared/events';
import type { SessionLog } from './session-log';

const HEARTBEAT_MS = 15_000;
const QUEUE_LIMIT_BYTES = 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

function frame(epoch: string, event: LogEvent): string {
  return `id: ${formatEventId(epoch, event.seq)}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** The client's cursor: the browser's own `Last-Event-ID` is newer than the query a reopened stream started from. */
export function eventStreamCursor(req: Request): string | null {
  return req.headers.get('last-event-id') || new URL(req.url).searchParams.get(LAST_EVENT_ID_PARAM) || null;
}

/** The session's event log as an SSE response: a replay from the client's cursor, then every event as it is appended. */
export function eventStream(log: SessionLog, lastEventId: string | null, signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  const cursor = lastEventId === null ? null : parseEventId(lastEventId);
  const resumes = cursor !== null && cursor.epoch === log.epoch;

  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let done = false;
  // True while the consumer has asked for data and nothing was left to give it.
  let starved = false;
  let live: string[] = [];
  let liveBytes = 0;

  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(heartbeat);
    signal.removeEventListener('abort', finish);
    unsubscribe();
    live = [];
    try {
      controller?.close();
    } catch {
      // The consumer cancelled first, so the stream is already closed.
    }
  };

  // Subscribed before the backlog is read, so no event falls between the replay and the live stream.
  // A log closed under the stream ends it; the client reconnects and gets the replacement log behind a `reset`.
  const unsubscribe = log.subscribe((event) => {
    if (done) return;
    const text = frame(log.epoch, event);
    live.push(text);
    liveBytes += Buffer.byteLength(text);
    // A waiting consumer takes the event at once, whatever its size; only one that is behind can overflow the queue.
    if (starved) flush();
    // A consumer this far behind is cut loose; it reconnects with its cursor and reads the rest from the log.
    else if (liveBytes > QUEUE_LIMIT_BYTES) finish();
  }, finish);
  // The backlog is read from this snapshot on demand, so a large history never counts against the live queue.
  const backlog = log.since(resumes ? cursor.seq : 0);
  let backlogAt = 0;
  // Never empty, so a resume with nothing new still sends a first byte and every proxy passes the headers on.
  let head = `retry: ${STREAM_RETRY_MS}\n\n${resumes ? '' : frame(log.epoch, { type: 'reset', seq: 0 })}`;

  const flush = () => {
    if (done || controller === undefined) return;
    let chunk = head;
    head = '';
    while (backlogAt < backlog.length && chunk.length < CHUNK_BYTES) {
      const event = backlog[backlogAt++];
      if (event !== undefined) chunk += frame(log.epoch, event);
    }
    if (chunk === '' && live.length > 0) {
      chunk = live.join('');
      live = [];
      liveBytes = 0;
    }
    starved = chunk === '';
    if (!starved) controller.enqueue(encoder.encode(chunk));
  };

  const heartbeat = setInterval(() => {
    if (done || !starved || controller === undefined) return;
    starved = false;
    controller.enqueue(encoder.encode(`event: ${STREAM_PING}\ndata: {}\n\n`));
  }, HEARTBEAT_MS);

  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      // A log closed between `open()` and this stream never notifies it, so the stream ends here.
      if (signal.aborted || log.closed) finish();
      else signal.addEventListener('abort', finish, { once: true });
    },
    pull() {
      flush();
    },
    cancel() {
      finish();
    },
  });

  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    },
  });
}
