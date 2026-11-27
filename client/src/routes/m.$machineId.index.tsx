import type { Project } from '@arcremote/shared/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { FolderOpenIcon, RefreshCwIcon, XIcon } from 'lucide-react';
import { useState } from 'react';
import { errorMessage, listMachines, listProjects, qk, removeProject } from '@/api';
import { FolderPicker } from '@/components/folder-picker';
import { PageHeader } from '@/components/page-header';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';

export const Route = createFileRoute('/m/$machineId/')({
  component: ProjectsPage,
});

function ProjectsPage() {
  const { machineId } = Route.useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [picking, setPicking] = useState(false);
  const [removing, setRemoving] = useState<Project | null>(null);

  const machines = useQuery({ queryKey: qk.machines, queryFn: listMachines });
  const machine = machines.data?.find((entry) => entry.id === machineId);
  const projects = useQuery({ queryKey: qk.projects(machineId), queryFn: () => listProjects(machineId) });

  const remove = useMutation({
    mutationFn: (project: Project) => removeProject(machineId, project.id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.projects(machineId) }),
    onError: (error) =>
      toast.add({ type: 'error', title: 'Could not remove the folder', description: errorMessage(error) }),
    onSettled: () => setRemoving(null),
  });

  const openButton = (
    <Button className="h-10 md:h-8" onClick={() => setPicking(true)}>
      <FolderOpenIcon />
      Open a folder
    </Button>
  );

  return (
    <>
      <PageHeader title="Folders" subtitle={machine?.name ?? machineId} actions={openButton} />

      <div className="mx-auto flex w-full min-w-0 max-w-2xl flex-col gap-3 p-4">
        {projects.isPending ? (
          <div className="flex flex-col gap-2" role="status" aria-label="Loading folders">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : projects.isError ? (
          <div className="flex flex-col items-start gap-2">
            <p role="alert" className="break-words text-destructive text-sm">
              {errorMessage(projects.error)}
            </p>
            <Button variant="outline" className="h-10 md:h-8" onClick={() => projects.refetch()}>
              <RefreshCwIcon />
              Try again
            </Button>
          </div>
        ) : projects.data.length === 0 ? (
          <div className="flex flex-col items-start gap-3 rounded-lg border p-4">
            <div className="flex flex-col gap-1">
              <h2 className="font-medium text-sm">No folders yet</h2>
              <p className="text-muted-foreground text-sm">
                Open a folder on this machine to see its Claude Code sessions and start a new one.
              </p>
            </div>
            {openButton}
          </div>
        ) : (
          <ul className="flex min-w-0 flex-col divide-y rounded-lg border">
            {projects.data.map((project) => (
              <li key={project.id} className="flex min-w-0 items-center gap-1 pr-1">
                <Link
                  to="/m/$machineId/p/$projectId/new"
                  params={{ machineId, projectId: project.id }}
                  className="flex min-h-14 min-w-0 flex-1 flex-col justify-center gap-0.5 rounded-md px-3 py-2 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="truncate font-medium text-sm">{project.name}</span>
                  <span className="wrap-anywhere font-mono text-muted-foreground text-xs">{project.path}</span>
                </Link>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-10 shrink-0"
                  aria-label={`Remove ${project.name} from the list`}
                  onClick={() => setRemoving(project)}
                >
                  <XIcon />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <FolderPicker
        machineId={machineId}
        open={picking}
        onOpenChange={setPicking}
        onOpened={(project) =>
          navigate({ to: '/m/$machineId/p/$projectId/new', params: { machineId, projectId: project.id } })
        }
      />

      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setRemoving(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this folder from the list?</AlertDialogTitle>
            <AlertDialogDescription className="min-w-0 wrap-anywhere">
              {removing?.path ?? 'This folder'} is removed from arcRemote's folder list on this machine. Its files and
              Claude Code sessions stay on disk; opening the folder again brings them back.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-10 md:h-8" disabled={remove.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              className="h-10 md:h-8"
              disabled={remove.isPending}
              onClick={() => removing && remove.mutate(removing)}
            >
              {remove.isPending ? 'Removing…' : 'Remove folder'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
