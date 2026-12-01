const HEARTBEAT_MS = 15_000;
// Counted in chunks: a reader this far behind is gone, and on reconnect the client refetches whatever it missed.
const BACKLOG_LIMIT = 256;

/** An SSE response that writes each `send` as a named event and a comment heartbeat between them; `subscribe` returns its unsubscribe. */
export function changeStream(
  subscribe: (send: (event: string, data: unknown) => void) => () => void,
  signal: AbortSignal,
): Response {
  const encoder = new TextEncoder();
  let finish = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let done = false;
      const write = (text: string) => {
        if (done) return;
        controller.enqueue(encoder.encode(text));
        if ((controller.desiredSize ?? 0) < -BACKLOG_LIMIT) finish();
      };
      const unsubscribe = subscribe((event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      const heartbeat = setInterval(() => write(': keep-alive\n\n'), HEARTBEAT_MS);
      finish = () => {
        if (done) return;
        done = true;
        clearInterval(heartbeat);
        unsubscribe();
        signal.removeEventListener('abort', finish);
        try {
          controller.close();
        } catch {
          // The consumer cancelled first, so the stream is already closed.
        }
      };
      if (signal.aborted) {
        finish();
        return;
      }
      signal.addEventListener('abort', finish, { once: true });
      // Written at once so a buffering proxy passes the headers on and the browser's `open` fires.
      write(': open\n\n');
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
