import type { SessionState, TaskRun, ToolResult } from '@arcremote/shared/session-reducer';
import { isObject, isSubagentTool, str, WORKFLOW_TOOL } from './tool-activity';

/** `ended`: it stopped running but no outcome reached this view, as for a task run outside this app. */
export type TaskEntryStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'ended';

export type TaskEntryKind = 'agent' | 'workflow' | 'shell' | 'other';

export interface TaskEntry {
  /** The call's tool-use id, or `task:<task id>` for a task with no call in the transcript. */
  key: string;
  kind: TaskEntryKind;
  title: string;
  description: string;
  status: TaskEntryStatus;
  /** The task outlives its call, so the call's result is only a launch notice. */
  background: boolean;
  /** Shown as a task row where it was called: a subagent, a workflow, or a call with blocks of its own. */
  inline: boolean;
  input?: unknown;
  result?: ToolResult;
  run?: TaskRun;
  /** Set while the task is in the live set, which is what `stopTask` can reach. */
  liveTaskId?: string;
}

function kindOf(name: string | undefined, run: TaskRun | undefined): TaskEntryKind {
  if ((name !== undefined && isSubagentTool(name)) || run?.taskType === 'local_agent') return 'agent';
  if (name === WORKFLOW_TOOL || run?.taskType === 'local_workflow') return 'workflow';
  if (name === 'Bash' || run?.taskType === 'local_bash') return 'shell';
  return 'other';
}

function titleOf(kind: TaskEntryKind, name: string | undefined, input: unknown, run: TaskRun | undefined): string {
  const fields = isObject(input) ? input : {};
  if (kind === 'agent') return run?.subagentType ?? str(fields.subagent_type) ?? 'Subagent';
  if (kind === 'workflow') return run?.workflowName ?? str(fields.name) ?? 'Workflow';
  if (kind === 'shell') return 'Background command';
  return name ?? run?.taskType ?? 'Task';
}

function statusOf(
  background: boolean,
  result: ToolResult | undefined,
  run: TaskRun | undefined,
  inLiveSet: boolean,
  live: boolean,
): TaskEntryStatus {
  if (run && run.status !== 'running') return run.status;
  if (inLiveSet) return 'running';
  if (result === undefined) {
    if (live) return 'running';
    return run || !background ? 'stopped' : 'ended';
  }
  if (result.isError) return 'failed';
  // A background call answers at once with its launch notice, so its result says nothing about how the task went.
  return background ? 'ended' : 'completed';
}

/** The row of a task call still streaming in, before its item and any run exist. */
export function draftTaskEntry(key: string, name: string, input: unknown): TaskEntry {
  const kind = kindOf(name, undefined);
  const fields = isObject(input) ? input : {};
  return {
    key,
    kind,
    title: titleOf(kind, name, input, undefined),
    description: str(fields.description) ?? '',
    status: 'running',
    background: false,
    inline: true,
    input,
  };
}

/** Every subagent, workflow and background command of the session, oldest first, each joined to its `task_*` run. */
export function taskEntries(
  state: Pick<SessionState, 'items' | 'toolResults' | 'taskRuns' | 'tasks' | 'state'>,
): TaskEntry[] {
  const live = state.state === 'running' || state.state === 'requires_action';
  const liveIds = new Set(state.tasks.map((task) => task.taskId));
  const runsByCall = new Map<string, TaskRun>();
  for (const run of Object.values(state.taskRuns)) if (run.toolUseId) runsByCall.set(run.toolUseId, run);
  const scopes = new Set<string>();
  for (const item of state.items) if (item.parentToolUseId !== null) scopes.add(item.parentToolUseId);

  const entries: TaskEntry[] = [];
  const joined = new Set<string>();
  for (const item of state.items) {
    if (item.kind !== 'tool') continue;
    const run = runsByCall.get(item.toolUseId);
    if (run) joined.add(run.taskId);
    if (run?.ambient) continue;
    const fields = isObject(item.input) ? item.input : {};
    const agent = isSubagentTool(item.name);
    // Only agent and shell runs say whether they are backgrounded; every other task type runs apart from its call.
    // Without a run, an agent call is taken as background unless it opted out, since that is the tool's default.
    const background = run
      ? (run.backgrounded ?? true)
      : item.name === WORKFLOW_TOOL ||
        fields.run_in_background === true ||
        (agent && fields.run_in_background !== false);
    if (!agent && item.name !== WORKFLOW_TOOL && !background && !scopes.has(item.toolUseId)) continue;
    const kind = kindOf(item.name, run);
    const result = state.toolResults[item.toolUseId];
    const inLiveSet = run !== undefined && liveIds.has(run.taskId);
    entries.push({
      key: item.toolUseId,
      kind,
      title: titleOf(kind, item.name, item.input, run),
      description: str(fields.description) ?? run?.description ?? str(fields.command) ?? '',
      status: statusOf(background, result, run, inLiveSet, live),
      background,
      inline: agent || item.name === WORKFLOW_TOOL || scopes.has(item.toolUseId),
      input: item.input,
      result,
      run,
      liveTaskId: inLiveSet ? run.taskId : undefined,
    });
  }
  for (const run of Object.values(state.taskRuns)) {
    if (joined.has(run.taskId) || run.ambient) continue;
    const kind = kindOf(undefined, run);
    if (run.backgrounded === false && kind !== 'agent') continue;
    const inLiveSet = liveIds.has(run.taskId);
    entries.push({
      key: `task:${run.taskId}`,
      kind,
      title: titleOf(kind, undefined, undefined, run),
      description: run.description,
      status: run.status !== 'running' ? run.status : inLiveSet || live ? 'running' : 'ended',
      background: run.backgrounded ?? true,
      inline: false,
      run,
      liveTaskId: inLiveSet ? run.taskId : undefined,
    });
  }
  return entries;
}
