import type { LogEvent } from '@arcremote/shared/events';
import { initialSessionState, reduceSession, type SessionState } from '@arcremote/shared/session-reducer';
import { useEffect, useState } from 'react';
import { eventsUrl } from '@/api';

/** `not_found` is final: the session or its folder does not exist on the machine, so the stream is not retried. */
export type StreamConnection = 'connecting' | 'open' | 'reconnecting' | 'not_found';

const REOPEN_MIN_MS = 2000;
const REOPEN_MAX_MS = 30_000;
const MISSING_CODES = new Set(['session_not_found', 'project_not_found']);

// `EventSource` hides the HTTP status of a refused stream, so the same URL is fetched once to read it.
async function streamIsMissing(url: string, signal: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch(url, { headers: { accept: 'text/event-stream' }, signal });
    // A 200 here is an endless stream: its body is never read, the caller aborts it.
    if (res.status !== 404) return false;
    const body = (await res.json()) as { code?: unknown } | null;
    return typeof body?.code === 'string' && MISSING_CODES.has(body.code);
  } catch {
    return false;
  }
}

export function useSessionStream(
  machineId: string,
  projectId: string,
  sessionId: string,
): { state: SessionState; connection: StreamConnection; loaded: boolean } {
  const [state, setState] = useState<SessionState>(initialSessionState);
  const [connection, setConnection] = useState<StreamConnection>('connecting');
  // True once the first frame of a replay (the `reset` or any event) has been reduced into `state`.
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const url = eventsUrl(machineId, projectId, sessionId);
    let current = initialSessionState;
    let frame: number | null = null;
    let source: EventSource | null = null;
    let reopen: ReturnType<typeof setTimeout> | null = null;
    let probe: AbortController | null = null;
    let delay = REOPEN_MIN_MS;
    let closed = false;
    setState(initialSessionState);
    setConnection('connecting');
    setLoaded(false);

    // A replay delivers thousands of events in one burst: reduce each, render once per frame.
    const flush = () => {
      frame = null;
      setState(current);
      setLoaded(true);
    };
    const onMessage = (message: MessageEvent<string>) => {
      const event = JSON.parse(message.data) as LogEvent;
      // A resumed stream must never repeat an event; `reset` (seq 0) is the one frame that restarts the count.
      if (event.type !== 'reset' && event.seq <= current.lastSeq) return;
      current = reduceSession(current, event);
      frame ??= requestAnimationFrame(flush);
    };
    const retry = async () => {
      const controller = new AbortController();
      probe = controller;
      const missing = await streamIsMissing(url, controller.signal);
      controller.abort();
      if (closed) return;
      if (missing) {
        setConnection('not_found');
        return;
      }
      reopen = setTimeout(open, delay);
      delay = Math.min(delay * 2, REOPEN_MAX_MS);
    };
    const open = () => {
      source = new EventSource(url);
      source.onopen = () => {
        delay = REOPEN_MIN_MS;
        setConnection('open');
      };
      source.onmessage = onMessage;
      source.onerror = () => {
        if (closed) return;
        setConnection('reconnecting');
        // The browser retries by itself with Last-Event-ID unless the response was an HTTP error, which closes the source.
        if (source?.readyState === EventSource.CLOSED) {
          source.close();
          void retry();
        }
      };
    };
    open();

    return () => {
      closed = true;
      source?.close();
      probe?.abort();
      if (reopen !== null) clearTimeout(reopen);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [machineId, projectId, sessionId]);

  return { state, connection, loaded };
}
