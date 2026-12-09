import { LAST_EVENT_ID_PARAM, STREAM_PING } from '@arcremote/shared/api';
import type { LogEvent } from '@arcremote/shared/events';
import { initialSessionState, reduceSessionBatch, type SessionState } from '@arcremote/shared/session-reducer';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { eventsUrl, listMachines, qk } from '@/api';
import { onStreamWake, STREAM_CHECK_MS, STREAM_STALE_MS } from '@/lib/stream-wake';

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
  const online = useQuery({
    queryKey: qk.machines,
    queryFn: listMachines,
    select: (machines) => machines.some((machine) => machine.id === machineId && machine.online),
  }).data;
  const wakeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const baseUrl = eventsUrl(machineId, projectId, sessionId);
    let current = initialSessionState;
    let queue: LogEvent[] = [];
    let frame: number | null = null;
    let source: EventSource | null = null;
    let reopen: ReturnType<typeof setTimeout> | null = null;
    let probe: AbortController | null = null;
    let delay = REOPEN_MIN_MS;
    let lastEventId = '';
    let lastFrameAt = 0;
    // Set by the first ping on a source: an arcremote too old to ping is never judged stale.
    let pinged = false;
    let missing = false;
    let closed = false;
    setState(initialSessionState);
    setConnection('connecting');
    setLoaded(false);

    // A source the browser cannot resume (closed after an HTTP error, or dropped as stale) is reopened from the last event seen.
    const url = () =>
      lastEventId === '' ? baseUrl : `${baseUrl}?${new URLSearchParams({ [LAST_EVENT_ID_PARAM]: lastEventId })}`;

    // A replay delivers thousands of events in one burst: queue them, reduce and render once per frame.
    const flush = () => {
      frame = null;
      current = reduceSessionBatch(current, queue);
      queue = [];
      setState(current);
      setLoaded(true);
    };
    const onMessage = (message: MessageEvent<string>) => {
      lastFrameAt = Date.now();
      if (message.lastEventId !== '') lastEventId = message.lastEventId;
      queue.push(JSON.parse(message.data) as LogEvent);
      frame ??= requestAnimationFrame(flush);
    };
    const retry = async () => {
      const controller = new AbortController();
      probe = controller;
      const notFound = await streamIsMissing(url(), controller.signal);
      controller.abort();
      // A wake while the probe ran has opened a new source already.
      if (closed || probe !== controller) return;
      probe = null;
      if (notFound) {
        missing = true;
        setConnection('not_found');
        return;
      }
      reopen = setTimeout(open, delay);
      delay = Math.min(delay * 2, REOPEN_MAX_MS);
    };
    const open = () => {
      reopen = null;
      pinged = false;
      lastFrameAt = Date.now();
      const es = new EventSource(url());
      source = es;
      es.onopen = () => {
        delay = REOPEN_MIN_MS;
        lastFrameAt = Date.now();
        setConnection('open');
      };
      es.onmessage = onMessage;
      es.addEventListener(STREAM_PING, () => {
        pinged = true;
        lastFrameAt = Date.now();
      });
      es.onerror = () => {
        if (closed || source !== es) return;
        setConnection('reconnecting');
        // The browser retries by itself with Last-Event-ID unless the response was an HTTP error, which closes the source.
        if (es.readyState === EventSource.CLOSED) {
          es.close();
          void retry();
        }
      };
    };
    const stale = () => source?.readyState === EventSource.OPEN && pinged && Date.now() - lastFrameAt > STREAM_STALE_MS;
    const reopenNow = () => {
      source?.close();
      probe?.abort();
      probe = null;
      if (reopen !== null) clearTimeout(reopen);
      delay = REOPEN_MIN_MS;
      setConnection('reconnecting');
      open();
    };
    // A source the browser is already reconnecting is left to it; one waiting out a backoff or gone silent is reopened at once.
    const wake = () => {
      if (closed || missing) return;
      if (stale() || source?.readyState === EventSource.CLOSED) reopenNow();
    };
    const watchdog = setInterval(() => {
      if (!closed && stale()) reopenNow();
    }, STREAM_CHECK_MS);
    const stopWake = onStreamWake(wake);
    wakeRef.current = wake;
    open();

    return () => {
      closed = true;
      wakeRef.current = null;
      stopWake();
      clearInterval(watchdog);
      source?.close();
      probe?.abort();
      if (reopen !== null) clearTimeout(reopen);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [machineId, projectId, sessionId]);

  // The machine's tunnel coming back makes a backoff pointless; declared after the stream effect so it never runs before it.
  useEffect(() => {
    if (online) wakeRef.current?.();
  }, [online]);

  return { state, connection, loaded };
}
