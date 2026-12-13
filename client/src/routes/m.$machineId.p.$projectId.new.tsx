import { initialSessionState } from '@arcremote/shared/session-reducer';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { ApiError, listSessions, qk } from '@/api';
import { Composer } from '@/components/chat/composer';
import { ChatNotFound, Transcript } from '@/components/chat/transcript';
import { FilePanelButton } from '@/components/file-panel';
import { GitPanelButton } from '@/components/git-panel';
import { PageHeader } from '@/components/page-header';
import { useProjectCommands } from '@/hooks/use-project-commands';

export const Route = createFileRoute('/m/$machineId/p/$projectId/new')({
  component: NewSessionPage,
});

function NewSessionPage() {
  const { machineId, projectId } = Route.useParams();
  const navigate = useNavigate();
  // The sidebar keeps this list loaded; here it only tells whether the folder still exists on the machine.
  const sessions = useQuery({
    queryKey: qk.sessions(machineId, projectId),
    queryFn: () => listSessions(machineId, projectId),
  });
  const projectMissing = sessions.error instanceof ApiError && sessions.error.code === 'project_not_found';
  const commands = useProjectCommands(machineId, projectId, initialSessionState, !projectMissing).length > 0;

  const openSession = (sessionId: string) =>
    navigate({
      to: '/m/$machineId/p/$projectId/s/$sessionId',
      params: { machineId, projectId, sessionId },
      replace: true,
    });

  return (
    // A fixed height, not `flex-1`: the layout around the outlet grows with its content, and the transcript must scroll inside.
    <div className="flex h-[calc(100dvh-var(--app-bar-height))] min-w-0 flex-col">
      <PageHeader
        title={projectMissing ? 'Not found' : 'New session'}
        actions={
          projectMissing ? undefined : (
            <>
              <FilePanelButton projectId={projectId} />
              <GitPanelButton projectId={projectId} />
            </>
          )
        }
      />
      {projectMissing ? (
        <ChatNotFound
          machineId={machineId}
          title="Folder not found"
          message="This folder is no longer open on the machine. Open it again from the folder list."
        />
      ) : (
        <>
          <Transcript state={initialSessionState} connection="open" loaded tasks={[]} commands={commands} />
          <Composer
            // A draft belongs to one folder, so moving to another folder's new-session page starts from that folder's draft.
            key={projectId}
            machineId={machineId}
            projectId={projectId}
            sessionId={null}
            state={initialSessionState}
            onCreated={openSession}
            onForked={openSession}
          />
        </>
      )}
    </div>
  );
}
