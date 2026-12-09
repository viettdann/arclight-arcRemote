import { MACHINES_CHANGED, ROUTES, SESSIONS_CHANGED, STREAM_PING, SessionsChangedData } from '@arcremote/shared/api';
import { type QueryClient, type QueryKey, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { isSessionListKey, machinePath, qk } from '@/api';
import { onStreamWake, STREAM_CHECK_MS, STREAM_STALE_MS } from '@/lib/stream-wake';

const FLUSH_MS = 300;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000];
// An arcremote older than its `/events` route never opens the stream, so its lists are refreshed on this beat instead.
const REFRESH_WHILE_DOWN_MS = 10_000;

type KeysFor = (data: string) => QueryKey[];

// Events carry no rows: they mark queries stale, and TanStack Query refetches the ones on screen.
function openChangeStream(
  qc: QueryClient,
  url: string,
  listeners: Record<string, KeysFor>,
  onOpen: () => void,
): () => void {
  const pending = new Map<string, QueryKey>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let downTimer: ReturnType<typeof setInterval> | undefined;
  let source: EventSource | null = null;
  let attempts = 0;
  let lastFrameAt = 0;
  // Set by the first ping on a source: a sender too old to ping is never judged stale.
  let pinged = false;
  let stopped = false;

  // Batched per key without cancelling in-flight fetches, so a burst of events refetches once.
  const flush = () => {
    flushTimer = undefined;
    for (const queryKey of pending.values()) void qc.invalidateQueries({ queryKey }, { cancelRefetch: false });
    pending.clear();
  };

  const connect = () => {
    retryTimer = undefined;
    pinged = false;
    lastFrameAt = Date.now();
    const es = new EventSource(url);
    source = es;
    // Every open, the first included, and cancelling a fetch in flight: it may predate the subscription.
    es.onopen = () => {
      attempts = 0;
      lastFrameAt = Date.now();
      clearInterval(downTimer);
      downTimer = undefined;
      onOpen();
    };
    for (const [event, keysFor] of Object.entries(listeners)) {
      es.addEventListener(event, (message: MessageEvent<string>) => {
        lastFrameAt = Date.now();
        const keys = keysFor(message.data);
        if (keys.length === 0) return;
        for (const key of keys) pending.set(JSON.stringify(key), key);
        flushTimer ??= setTimeout(flush, FLUSH_MS);
      });
    }
    es.addEventListener(STREAM_PING, () => {
      pinged = true;
      lastFrameAt = Date.now();
    });
    es.onerror = () => {
      // CONNECTING means the browser retries by itself; CLOSED means an HTTP error made it give up.
      if (stopped || es.readyState !== EventSource.CLOSED) return;
      es.close();
      downTimer ??= setInterval(onOpen, REFRESH_WHILE_DOWN_MS);
      retryTimer = setTimeout(connect, RETRY_MS[Math.min(attempts, RETRY_MS.length - 1)]);
      attempts += 1;
    };
  };

  const stale = () => source?.readyState === EventSource.OPEN && pinged && Date.now() - lastFrameAt > STREAM_STALE_MS;
  const reconnectNow = () => {
    source?.close();
    clearTimeout(retryTimer);
    attempts = 0;
    connect();
  };
  // A source the browser is already reconnecting is left to it; one waiting out a backoff or gone silent is reopened at once.
  const stopWake = onStreamWake(() => {
    if (!stopped && (stale() || source?.readyState === EventSource.CLOSED)) reconnectNow();
  });
  const watchdog = setInterval(() => {
    if (!stopped && stale()) reconnectNow();
  }, STREAM_CHECK_MS);

  connect();
  return () => {
    stopped = true;
    stopWake();
    clearInterval(watchdog);
    clearTimeout(flushTimer);
    clearTimeout(retryTimer);
    clearInterval(downTimer);
    source?.close();
  };
}

// The project list goes stale too: it carries each folder's run activity.
function sessionChangeKeys(machineId: string, data: string): QueryKey[] {
  try {
    const parsed = SessionsChangedData.safeParse(JSON.parse(data));
    return parsed.success ? [qk.sessions(machineId, parsed.data.projectId), qk.projects(machineId)] : [];
  } catch {
    return [];
  }
}

/** Keeps `qk.machines` current from the server's event stream; mount once for the whole app. */
export function useMachineListEvents(): void {
  const qc = useQueryClient();
  useEffect(
    () =>
      openChangeStream(qc, ROUTES.events, { [MACHINES_CHANGED]: () => [qk.machines] }, () => {
        void qc.invalidateQueries({ queryKey: qk.machines });
      }),
    [qc],
  );
}

/** Keeps a machine's `qk.sessions` lists and `qk.projects` current from its event stream; null while the machine is offline opens nothing. */
export function useSessionListEvents(machineId: string | null): void {
  const qc = useQueryClient();
  useEffect(() => {
    if (machineId === null) return;
    return openChangeStream(
      qc,
      machinePath(machineId, ROUTES.machine.machineEvents),
      { [SESSIONS_CHANGED]: (data) => sessionChangeKeys(machineId, data) },
      () => {
        void qc.invalidateQueries({ predicate: isSessionListKey(machineId) });
        void qc.invalidateQueries({ queryKey: qk.projects(machineId) });
      },
    );
  }, [qc, machineId]);
}
