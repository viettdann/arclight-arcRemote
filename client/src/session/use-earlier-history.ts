import type { LogEvent } from '@arcremote/shared/events';
import {
  initialSessionState,
  reduceSessionBatch,
  type SessionState,
  type TaskRun,
  type ToolResult,
  type TranscriptItem,
} from '@arcremote/shared/session-reducer';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import { errorMessage, getEarlierEvents, getHistoryBefore, qk } from '@/api';

/** The control on the compaction marker that loads the transcript before it. */
export interface EarlierHistory {
  /** The compaction at the top of the transcript with history before it still unread; null when there is none. */
  compactionId: string | null;
  loading: boolean;
  error: string | null;
  load: () => void;
}

interface Loaded {
  /** The first main-thread item of the streamed transcript these stretches go above. */
  anchor: string;
  items: TranscriptItem[];
  toolResults: Record<string, ToolResult>;
  taskRuns: Record<string, TaskRun>;
  /** True when the compaction at the top has nothing readable before it. */
  ended: boolean;
}

function mainHead(items: TranscriptItem[]): TranscriptItem | undefined {
  return items.find((item) => item.parentToolUseId === null);
}

/** What the stream left out of a tail replay, read as soon as the tail is there. */
export interface EarlierEvents {
  loading: boolean;
  error: string | null;
  retry: () => void;
}

/** The streamed state with the events before its tail in front, once they have arrived. */
export function useEarlierEvents(
  machineId: string,
  projectId: string,
  sessionId: string,
  stream: SessionState,
): { state: SessionState; rest: EarlierEvents } {
  const before = stream.earlierBefore;
  const { data, isFetching, error, refetch } = useQuery({
    queryKey: qk.earlierEvents(machineId, projectId, sessionId, before),
    queryFn: async ({ signal }) => {
      const { events } = await getEarlierEvents(machineId, projectId, sessionId, before ?? '', signal);
      const { items, toolResults, taskRuns, advisorModel } = reduceSessionBatch(initialSessionState, events);
      return { items, toolResults, taskRuns, advisorModel };
    },
    enabled: before !== null,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    structuralSharing: false,
  });
  const state = useMemo(
    () =>
      data === undefined
        ? stream
        : {
            ...stream,
            items: [...data.items, ...stream.items],
            toolResults: { ...data.toolResults, ...stream.toolResults },
            taskRuns: { ...data.taskRuns, ...stream.taskRuns },
            advisorModel: stream.advisorModel ?? data.advisorModel,
          },
    [stream, data],
  );
  const rest = useMemo(
    () => ({
      loading: isFetching && data === undefined,
      error: error === null ? null : errorMessage(error),
      retry: () => void refetch(),
    }),
    [isFetching, data, error, refetch],
  );
  return { state, rest };
}

/** The streamed state with the stretches read before its first compaction on demand, since the event log starts at the last one. */
export function useEarlierHistory(
  machineId: string,
  projectId: string,
  sessionId: string,
  stream: SessionState,
): { state: SessionState; earlier: EarlierHistory } {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const anchor = mainHead(stream.items)?.id;
  // A replay that starts somewhere else, such as a log rebuilt after a new compaction, leaves the stretches read before it unplaced.
  const current = loaded !== null && loaded.anchor === anchor ? loaded : null;
  const state = useMemo(
    () =>
      current === null
        ? stream
        : {
            ...stream,
            items: [...current.items, ...stream.items],
            toolResults: { ...current.toolResults, ...stream.toolResults },
            taskRuns: { ...current.taskRuns, ...stream.taskRuns },
          },
    [stream, current],
  );

  const read = useMutation({
    mutationFn: ({ before }: { before: string; anchor: string }) =>
      getHistoryBefore(machineId, projectId, sessionId, before),
    onSuccess: ({ messages }, { before, anchor }) => {
      const events = messages.map((message, i) => ({ type: 'history', seq: i + 1, message }) as LogEvent);
      const stretch = reduceSessionBatch(initialSessionState, events);
      setLoaded((prev) => {
        const base: Loaded =
          prev?.anchor === anchor ? prev : { anchor, items: [], toolResults: {}, taskRuns: {}, ended: false };
        // A stretch read for a top the transcript no longer has would go in the wrong place.
        if ((mainHead(base.items)?.id ?? anchor) !== before) return prev;
        // A prompt still unanswered when the compaction ran is in the stream after the marker and can also be stored before it.
        const shown = new Set([...base.items, ...stream.items].map((item) => item.id));
        const items = stretch.items.filter((item) => !shown.has(item.id));
        if (mainHead(items) === undefined) return { ...base, ended: true };
        return {
          anchor,
          items: [...items, ...base.items],
          toolResults: { ...stretch.toolResults, ...base.toolResults },
          taskRuns: { ...stretch.taskRuns, ...base.taskRuns },
          ended: false,
        };
      });
    },
  });

  const head = mainHead(state.items);
  const compactionId = head?.kind === 'compaction' && !current?.ended ? head.id : null;
  const { mutate, isPending, error } = read;
  const load = useCallback(() => {
    if (compactionId !== null && anchor !== undefined) mutate({ before: compactionId, anchor });
  }, [compactionId, anchor, mutate]);
  const earlier = useMemo(
    () => ({ compactionId, loading: isPending, error: error === null ? null : errorMessage(error), load }),
    [compactionId, isPending, error, load],
  );
  return { state, earlier };
}
