import type { BackgroundTask } from '@arcremote/shared/session-reducer';
import { useMutation } from '@tanstack/react-query';
import { ListTodoIcon, Loader2Icon, SquareIcon } from 'lucide-react';
import { errorMessage, stopTask } from '@/api';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace';

export interface TasksPanelProps {
  machineId: string;
  projectId: string;
  sessionId: string;
  tasks: BackgroundTask[];
}

interface StopTaskButtonProps {
  machineId: string;
  projectId: string;
  sessionId: string;
  taskId: string;
  /** Shown beside the icon; without it the button is the icon alone. */
  label?: string;
  /** Names an icon-only button. */
  ariaLabel?: string;
}

export function StopTaskButton({ machineId, projectId, sessionId, taskId, label, ariaLabel }: StopTaskButtonProps) {
  const stop = useMutation({
    mutationFn: () => stopTask(machineId, projectId, sessionId, taskId),
    onError: (error) =>
      toast.add({ type: 'error', title: 'Could not stop the task', description: errorMessage(error) }),
  });
  return (
    <Button
      variant="outline"
      size={label ? 'sm' : 'icon'}
      className={label ? 'h-10 shrink-0 md:h-8' : 'size-10 shrink-0'}
      aria-label={ariaLabel}
      disabled={stop.isPending || stop.isSuccess}
      onClick={() => stop.mutate()}
    >
      {stop.isPending ? <Loader2Icon className="animate-spin" /> : <SquareIcon />}
      {label}
    </Button>
  );
}

function TaskRow({ machineId, projectId, sessionId, task }: Omit<TasksPanelProps, 'tasks'> & { task: BackgroundTask }) {
  const label = task.description || task.subagentType || task.taskType || 'Background task';
  return (
    <li className="flex min-w-0 items-center gap-2">
      <TraceLine status="running" className="min-w-0 flex-1">
        <TraceTitle className="text-foreground">{label}</TraceTitle>
        {task.subagentType || task.taskType ? (
          <TraceDescription className="hidden sm:inline">{task.subagentType ?? task.taskType}</TraceDescription>
        ) : null}
      </TraceLine>
      <StopTaskButton
        machineId={machineId}
        projectId={projectId}
        sessionId={sessionId}
        taskId={task.taskId}
        ariaLabel={`Stop task: ${label}`}
      />
    </li>
  );
}

export function TasksPanel({ machineId, projectId, sessionId, tasks }: TasksPanelProps) {
  const shown = tasks.filter((task) => !task.ambient);
  if (shown.length === 0) return null;
  return (
    <Trace className="rounded-lg border bg-background px-3 py-1">
      <TraceCollapsible defaultOpen>
        <TraceCollapsibleTrigger className="min-h-10">
          <TraceLine>
            <TraceIcon>
              <ListTodoIcon />
            </TraceIcon>
            <TraceTitle>
              {shown.length} background {shown.length === 1 ? 'task' : 'tasks'}
            </TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="mt-0 ml-0 border-l-0 pl-0">
          <ul className="flex min-w-0 flex-col gap-1 pb-1">
            {shown.map((task) => (
              <TaskRow
                key={task.taskId}
                machineId={machineId}
                projectId={projectId}
                sessionId={sessionId}
                task={task}
              />
            ))}
          </ul>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}
