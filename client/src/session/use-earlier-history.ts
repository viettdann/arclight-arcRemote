import type { LogEvent } from '@arcremote/shared/events';
import {
  initialSessionState,
  reduceSessionBatch,
  type SessionState,
  type TaskRun,
  type ToolResult,
  type TranscriptItem,
} from '@arcremote/shared/session-reducer';
import { useMutation } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import { errorMessage, getHistoryBefore } from '@/api';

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
        if (mainHead(stretch.items) === undefined) return { ...base, ended: true };
        return {
          anchor,
          items: [...stretch.items, ...base.items],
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
