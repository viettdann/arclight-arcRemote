import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ImageRef } from '@arcremote/shared/session-reducer';
import { ApiError, errorMessage, listProjects, listSessions, qk, sessionImageUrl } from '@/api';
import { ImageUrlContext } from '@/components/chat/blocks';
import { Composer } from '@/components/chat/composer';
import { RequestCard } from '@/components/chat/request-card';
import { taskEntries } from '@/components/chat/task-entries';
import { TasksPanel } from '@/components/chat/tasks-panel';
import { OpenTaskContext, type TaskSelection, TasksSheet, TasksSheetButton } from '@/components/chat/tasks-sheet';
import { ChatNotFound, Transcript } from '@/components/chat/transcript';
import { FilePanelButton } from '@/components/file-panel';
import { GitPanelButton } from '@/components/git-panel';
import { PageHeader } from '@/components/page-header';
import { SessionActions } from '@/components/session-actions';
import { Button } from '@/components/ui/button';
import { useProjectCommands } from '@/hooks/use-project-commands';
import { useEarlierEvents, useEarlierHistory } from '@/session/use-earlier-history';
import { useSessionStream } from '@/session/use-session-stream';

export const Route = createFileRoute('/m/$machineId/p/$projectId/s/$sessionId')({
  component: SessionPage,
});

function SessionPage() {
  const { machineId, projectId, sessionId } = Route.useParams();
  // Moving between sessions reuses this route: the key gives each session its own draft, scroll position and stream state.
  return <SessionChat key={sessionId} machineId={machineId} projectId={projectId} sessionId={sessionId} />;
}

function SessionChat({ machineId, projectId, sessionId }: { machineId: string; projectId: string; sessionId: string }) {
  const navigate = useNavigate();
  const stream = useSessionStream(machineId, projectId, sessionId);
  const { connection, loaded } = stream;
  const { state: full, rest } = useEarlierEvents(machineId, projectId, sessionId, stream.state);
  const { state, earlier } = useEarlierHistory(machineId, projectId, sessionId, full);
  const sessions = useQuery({
    queryKey: qk.sessions(machineId, projectId),
    queryFn: () => listSessions(machineId, projectId),
  });
  const session = sessions.data?.find((entry) => entry.sessionId === sessionId);
  const projects = useQuery({ queryKey: qk.projects(machineId), queryFn: () => listProjects(machineId) });
  const projectPath = projects.data?.find((project) => project.id === projectId)?.path ?? null;

  // A list cached before the session existed (a fork made from the menu) would hide the input, so a miss is read once more.
  const unlisted = sessions.isSuccess && !session;
  const { refetch } = sessions;
  useEffect(() => {
    if (unlisted) void refetch();
  }, [unlisted, refetch]);

  const projectMissing = sessions.error instanceof ApiError && sessions.error.code === 'project_not_found';
  const notFound = projectMissing || connection === 'not_found';

  const openSession = (id: string) =>
    navigate({ to: '/m/$machineId/p/$projectId/s/$sessionId', params: { machineId, projectId, sessionId: id } });

  const title = session ? (session.customTitle ?? session.summary).trim() || 'Untitled session' : 'Session';
  const subtitle = session ? (session.kind === 'local' ? 'Local session' : session.gitBranch) : undefined;
  const requests = session?.kind === 'local' ? [] : state.requests;
  const commands =
    useProjectCommands(machineId, projectId, state, session !== undefined && session.kind !== 'local').length > 0;
  const hasTasks = state.tasks.some((task) => !task.ambient);
  const { items, toolResults, taskRuns, tasks } = state;
  const runState = state.state;
  const entries = useMemo(
    () => taskEntries({ items, toolResults, taskRuns, tasks, state: runState }),
    [items, toolResults, taskRuns, tasks, runState],
  );
  const [tasksOpen, setTasksOpen] = useState(false);
  const [selection, setSelection] = useState<TaskSelection | null>(null);
  const openTask = useCallback((key: string) => {
    setSelection((prev) => ({ key, nonce: (prev?.nonce ?? 0) + 1 }));
    setTasksOpen(true);
  }, []);

  const imageUrl = useCallback(
    (image: ImageRef) => sessionImageUrl(machineId, projectId, sessionId, image),
    [machineId, projectId, sessionId],
  );

  return (
    // A fixed height, not `flex-1`: the layout around the outlet grows with its content, and the transcript must scroll inside.
    <div className="flex h-[calc(100dvh-var(--app-bar-height))] min-w-0 flex-col">
      <PageHeader
        title={notFound ? 'Not found' : title}
        subtitle={notFound ? undefined : subtitle}
        actions={
          notFound ? undefined : (
            <>
              {entries.length > 0 ? (
                <TasksSheetButton
                  entries={entries}
                  onClick={() => {
                    setSelection(null);
                    setTasksOpen(true);
                  }}
                />
              ) : null}
              <FilePanelButton projectId={projectId} />
              <GitPanelButton projectId={projectId} />
              {session ? (
                <SessionActions
                  machineId={machineId}
                  projectId={projectId}
                  session={session}
                  onDeleted={() => navigate({ to: '/m/$machineId', params: { machineId } })}
                  onForked={openSession}
                />
              ) : null}
            </>
          )
        }
      />
      {notFound ? (
        <ChatNotFound
          machineId={machineId}
          title={projectMissing ? 'Folder not found' : 'Session not found'}
          message={
            projectMissing
              ? 'This folder is no longer open on the machine. Open it again from the folder list.'
              : 'This session does not exist on the machine. It may have been deleted.'
          }
        />
      ) : (
        <ImageUrlContext value={imageUrl}>
          <OpenTaskContext value={openTask}>
            <Transcript
              state={state}
              connection={connection}
              loaded={loaded}
              commands={commands}
              projectPath={projectPath}
              tasks={entries}
              earlier={earlier}
              rest={rest}
            >
              <TasksSheet
                machineId={machineId}
                projectId={projectId}
                sessionId={sessionId}
                entries={entries}
                open={tasksOpen}
                onOpenChange={setTasksOpen}
                selection={selection}
              />
            </Transcript>
            {session && (hasTasks || requests.length > 0) ? (
              // An open question card caps its own height and keeps its footer in view, so the panel only gives way to the transcript.
              <div className="max-h-[35dvh] shrink-0 overflow-y-auto overscroll-contain px-3 pt-2 has-data-question-open:flex has-data-question-open:max-h-none has-data-question-open:min-h-0 has-data-question-open:shrink has-data-question-open:flex-col">
                <div className="mx-auto flex min-h-0 w-full max-w-3xl min-w-0 flex-col gap-2">
                  <TasksPanel machineId={machineId} projectId={projectId} sessionId={sessionId} tasks={state.tasks} />
                  {requests.map((request) => (
                    <RequestCard
                      key={request.requestId}
                      machineId={machineId}
                      projectId={projectId}
                      sessionId={sessionId}
                      request={request}
                    />
                  ))}
                </div>
              </div>
            ) : null}
            {session ? (
              <Composer
                machineId={machineId}
                projectId={projectId}
                sessionId={sessionId}
                state={state}
                local={session.kind === 'local'}
                onForked={openSession}
              />
            ) : sessions.isError ? (
              // Whether the session takes messages is not known without the list, so the input waits for it.
              <div className="flex shrink-0 flex-wrap items-center justify-center gap-3 border-t px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
                <p role="alert" className="min-w-0 text-destructive text-sm">
                  {errorMessage(sessions.error)}
                </p>
                <Button variant="outline" className="h-10 px-4" onClick={() => sessions.refetch()}>
                  Retry
                </Button>
              </div>
            ) : null}
          </OpenTaskContext>
        </ImageUrlContext>
      )}
    </div>
  );
}
