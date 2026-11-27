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

function TaskRow({ machineId, projectId, sessionId, task }: Omit<TasksPanelProps, 'tasks'> & { task: BackgroundTask }) {
  const stop = useMutation({
    mutationFn: () => stopTask(machineId, projectId, sessionId, task.taskId),
    onError: (error) =>
      toast.add({ type: 'error', title: 'Could not stop the task', description: errorMessage(error) }),
  });
  const label = task.description || task.subagentType || task.taskType || 'Background task';
  return (
    <li className="flex min-w-0 items-center gap-2">
      <TraceLine status="running" className="min-w-0 flex-1">
        <TraceTitle className="text-foreground">{label}</TraceTitle>
        {task.subagentType || task.taskType ? (
          <TraceDescription className="hidden sm:inline">{task.subagentType ?? task.taskType}</TraceDescription>
        ) : null}
      </TraceLine>
      <Button
        variant="outline"
        size="icon"
        className="size-10 shrink-0"
        aria-label={`Stop task: ${label}`}
        disabled={stop.isPending || stop.isSuccess}
        onClick={() => stop.mutate()}
      >
        {stop.isPending ? <Loader2Icon className="animate-spin" /> : <SquareIcon />}
      </Button>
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
