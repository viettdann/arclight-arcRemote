import type { ModelInfo, SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import type { EffortLevel, PermissionMode, SessionRunState } from './api';
import { CLAUDE_USAGE_WINDOW_LABELS, EffortLevelSchema, PermissionModeSchema } from './api';
import type { LogEvent, McpServerFailure, PendingRequest } from './events';
import { startupFailureText } from './startup-failure';

export type TranscriptImage = { mediaType: string; data: string } | { url: string } | ImageRef;

/** An image the machine left out of a message, by the message's uuid and its place among the message's images. */
export interface ImageRef {
  message: string;
  index: number;
}

interface ItemBase {
  id: string;
  /** The `tool_use` id of the subagent call this item belongs to; null on the main thread. */
  parentToolUseId: string | null;
}

export type TranscriptItem =
  | (ItemBase & { kind: 'user'; text: string; images: TranscriptImage[] })
  | (ItemBase & { kind: 'text'; text: string })
  | (ItemBase & {
      kind: 'thinking';
      text: string;
      /** The key of the draft it streamed as, when this view saw one. */
      draftKey?: string;
    })
  | (ItemBase & { kind: 'tool'; toolUseId: string; name: string; input: unknown })
  | (ItemBase & { kind: 'error'; text: string })
  | (ItemBase & { kind: 'rate_limit'; window: string | null; resetsAt: number | null })
  | (ItemBase & { kind: 'compaction'; trigger: string | null; preTokens: number | null });

/** A content block still streaming; replaced by a transcript item when its `assistant` message arrives. */
export interface Draft {
  parentToolUseId: string | null;
  messageId: string;
  index: number;
  type: 'text' | 'thinking' | 'tool';
  text: string;
  toolUseId?: string;
  name?: string;
  /** The tool input received so far, as the partial JSON text the API streams. */
  inputJson?: string;
}

/** One hunk of an `Edit` or `Write`, as the CLI's `structuredPatch` gives it: `lines` keep their ` `, `+` or `-` prefix. */
export interface PatchHunk {
  oldStart: number;
  newStart: number;
  lines: string[];
}

export interface ToolResult {
  content: unknown;
  isError: boolean;
  /** Present only on a live result: the stored transcript the history is read from drops `tool_use_result`. */
  patch?: PatchHunk[];
}

export interface BackgroundTask {
  taskId: string;
  taskType: string;
  description: string;
  subagentType?: string;
  parentTaskId?: string;
  ambient?: boolean;
}

export type TaskRunStatus = 'running' | 'completed' | 'failed' | 'stopped';

/** One task as its `task_*` events describe it; kept after it ends, unlike the live `tasks` set. */
export interface TaskRun {
  taskId: string;
  /** The SDK's id of the run shown; a resumed task gets a new one. */
  runId?: string;
  /** The call that started it, joining it to the transcript. */
  toolUseId?: string;
  taskType?: string;
  description: string;
  subagentType?: string;
  workflowName?: string;
  prompt?: string;
  status: TaskRunStatus;
  /** False while the spawning call blocks on it; set for agent and shell tasks only. */
  backgrounded?: boolean;
  /** The progress line while it runs, then the final summary. */
  summary?: string;
  error?: string;
  usage?: { totalTokens: number; toolUses: number; durationMs: number };
  ambient?: boolean;
}

export interface SessionState {
  items: TranscriptItem[];
  /** Keyed `<scope>:<message.id>:<index>`, scope being the parent tool-use id or `main`. */
  drafts: Record<string, Draft>;
  toolResults: Record<string, ToolResult>;
  requests: PendingRequest[];
  state: SessionRunState | null;
  tasks: BackgroundTask[];
  /** Every task this log has seen start, by task id, in start order. */
  taskRuns: Record<string, TaskRun>;
  commands: SlashCommand[];
  terminalCommands: string[];
  models: ModelInfo[];
  permissionMode: PermissionMode | null;
  model: string | null;
  effort: EffortLevel | null;
  /** The level Claude Code ran the last turn on while no effort was chosen, and the model that turn ran on. */
  defaultEffort: { model: string | null; level: EffortLevel } | null;
  /** The model the `advisor` tool consults; null until a message's usage names it. */
  advisorModel: string | null;
  /** The frame id the stream's replay starts at when the events before it are left to `earlierEvents`; null when it has them all. */
  earlierBefore: string | null;
  lastSeq: number;
  /** Per scope: the API message being delivered and how many of its blocks have arrived as `assistant` messages. */
  active: Record<string, { messageId: string; blocks: number }>;
}

export const initialSessionState: SessionState = {
  items: [],
  drafts: {},
  toolResults: {},
  requests: [],
  state: null,
  tasks: [],
  taskRuns: {},
  commands: [],
  terminalCommands: [],
  models: [],
  permissionMode: null,
  model: null,
  effort: null,
  defaultEffort: null,
  advisorModel: null,
  earlierBefore: null,
  lastSeq: 0,
  active: {},
};

type Loose = Record<string, unknown>;

// The owned arrays and records were copied by the running batch and are mutated in place only while it runs.
let batchActive = false;
let ownedItems: TranscriptItem[] | null = null;
let ownedToolResults: Record<string, ToolResult> | null = null;
let ownedUserIds: Set<string> | null = null;

function appendItems(items: TranscriptItem[], added: TranscriptItem[]): TranscriptItem[] {
  if (items === ownedItems) {
    items.push(...added);
    return items;
  }
  const copy = [...items, ...added];
  if (batchActive) {
    ownedItems = copy;
    ownedUserIds = null;
  }
  return copy;
}

function writableToolResults(toolResults: Record<string, ToolResult>): Record<string, ToolResult> {
  if (toolResults === ownedToolResults) return toolResults;
  const copy = { ...toolResults };
  if (batchActive) ownedToolResults = copy;
  return copy;
}

function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

// `tool_use_result` is the CLI's own output object; a hunk missing a field or with a non-positive start is dropped rather than numbered wrong.
function patchOf(toolUseResult: unknown): PatchHunk[] | undefined {
  if (!isObject(toolUseResult) || !Array.isArray(toolUseResult.structuredPatch)) return undefined;
  const hunks: PatchHunk[] = [];
  for (const hunk of toolUseResult.structuredPatch) {
    if (!isObject(hunk) || !Array.isArray(hunk.lines)) return undefined;
    const oldStart = positive(hunk.oldStart);
    const newStart = positive(hunk.newStart);
    if (oldStart === undefined || newStart === undefined) return undefined;
    if (!hunk.lines.every((line) => typeof line === 'string')) return undefined;
    hunks.push({ oldStart, newStart, lines: hunk.lines as string[] });
  }
  return hunks.length > 0 ? hunks : undefined;
}

function scopeOf(parent: string | null): string {
  return parent ?? 'main';
}

export function draftKey(parentToolUseId: string | null, messageId: string, index: number): string {
  return `${scopeOf(parentToolUseId)}:${messageId}:${index}`;
}

export function imageOf(block: Record<string, unknown>): TranscriptImage | null {
  const source = block.source;
  if (!isObject(source)) return null;
  const data = str(source.data);
  if (source.type === 'base64' && data !== undefined) {
    return { mediaType: str(source.media_type) ?? 'image/png', data };
  }
  const message = str(source.message);
  if (source.type === 'ref' && message !== undefined && typeof source.index === 'number') {
    return { message, index: source.index };
  }
  const url = str(source.url);
  return source.type === 'url' && url !== undefined ? { url } : null;
}

const COMMAND_NAME_RE = /<command-name>(.*?)<\/command-name>/s;
const COMMAND_MESSAGE_RE = /<command-message>(.*?)<\/command-message>/s;
const COMMAND_ARGS_RE = /<command-args>(.*?)<\/command-args>/s;

// The text a user entry shows as a bubble, or null for one Claude Code wrote itself (notifications, meta and command output).
function userDisplayText(message: Loose, text: string): string | null {
  // A loaded skill's body arrives live as `isSynthetic`; history already leaves meta entries out.
  if (message.isMeta === true || message.isSynthetic === true || message.isCompactSummary === true) return null;
  const human = isObject(message.origin) && message.origin.kind === 'human';
  if (isObject(message.origin) && !human) return null;
  const trimmed = text.trim();
  if (!human && trimmed.startsWith('<local-command-')) return null;
  if (!trimmed.startsWith('<command-name>') && !trimmed.startsWith('<command-message>')) return text;
  const name = (COMMAND_NAME_RE.exec(trimmed)?.[1] ?? COMMAND_MESSAGE_RE.exec(trimmed)?.[1] ?? '').trim();
  if (name === '') return text;
  const args = (COMMAND_ARGS_RE.exec(trimmed)?.[1] ?? '').trim();
  const command = name.startsWith('/') ? name : `/${name}`;
  return args === '' ? command : `${command} ${args}`;
}

function reduceUser(state: SessionState, id: string, parent: string | null, message: Loose): SessionState {
  const inner = isObject(message.message) ? message.message : {};
  const content = inner.content;
  let text = '';
  const images: TranscriptImage[] = [];
  let toolResults = state.toolResults;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    const toolResultCount = content.filter((block) => isObject(block) && block.type === 'tool_result').length;
    const parts: string[] = [];
    for (const block of content) {
      if (!isObject(block)) continue;
      if (block.type === 'text') {
        const part = str(block.text);
        if (part) parts.push(part);
      } else if (block.type === 'image') {
        const image = imageOf(block);
        if (image) images.push(image);
      } else if (block.type === 'tool_result') {
        const toolUseId = str(block.tool_use_id);
        if (toolUseId === undefined) continue;
        if (toolResults === state.toolResults) toolResults = writableToolResults(toolResults);
        const result: ToolResult = { content: block.content ?? '', isError: block.is_error === true };
        // `tool_use_result` belongs to the message, so it is only read when the message answers a single call.
        const patch = toolResultCount === 1 ? patchOf(message.tool_use_result) : undefined;
        if (patch) result.patch = patch;
        toolResults[toolUseId] = result;
      }
    }
    text = parts.join('\n');
  }
  if (text !== '') {
    const shown = userDisplayText(message, text);
    if (shown === null) return toolResults === state.toolResults ? state : { ...state, toolResults };
    text = shown;
  }
  if (text === '' && images.length === 0) {
    return toolResults === state.toolResults ? state : { ...state, toolResults };
  }
  const item: TranscriptItem = { kind: 'user', id, parentToolUseId: parent, text, images };
  // arcremote appends the user message it builds and the CLI can echo it: the uuid makes it one item.
  if (batchActive) {
    const items = appendItems(state.items, []);
    ownedUserIds ??= new Set(items.filter((i) => i.kind === 'user').map((i) => i.id));
    if (ownedUserIds.has(id)) return { ...state, toolResults, items };
    ownedUserIds.add(id);
    return { ...state, toolResults, items: appendItems(items, [item]) };
  }
  for (let i = state.items.length - 1; i >= 0; i--) {
    const prev = state.items[i];
    if (prev?.kind === 'user' && prev.id === id) return { ...state, toolResults };
  }
  return { ...state, toolResults, items: appendItems(state.items, [item]) };
}

function advisorModelOf(usage: unknown): string | undefined {
  if (!isObject(usage) || !Array.isArray(usage.iterations)) return undefined;
  for (const iteration of usage.iterations) {
    if (isObject(iteration) && iteration.type === 'advisor_message') return str(iteration.model);
  }
  return undefined;
}

function reduceAssistant(state: SessionState, id: string, parent: string | null, inner: Loose): SessionState {
  const content = Array.isArray(inner.content) ? inner.content : [];
  const scope = scopeOf(parent);
  const messageId = str(inner.id) ?? id;
  const current = state.active[scope];
  const start = current?.messageId === messageId ? current.blocks : 0;
  const added: TranscriptItem[] = [];
  let drafts = state.drafts;
  let toolResults = state.toolResults;
  // Every block of this API message up to the ones delivered here is final, so its draft goes even if a block was skipped.
  const delivered = start + content.length;
  for (const [key, draft] of Object.entries(state.drafts)) {
    if (draft.parentToolUseId !== parent || draft.messageId !== messageId || draft.index >= delivered) continue;
    if (drafts === state.drafts) drafts = { ...drafts };
    delete drafts[key];
  }
  content.forEach((block, offset) => {
    if (!isObject(block)) return;
    const itemId = `${id}:${offset}`;
    if (block.type === 'text') {
      const text = str(block.text) ?? '';
      if (text !== '') added.push({ kind: 'text', id: itemId, parentToolUseId: parent, text });
    } else if (block.type === 'thinking') {
      const item: TranscriptItem = {
        kind: 'thinking',
        id: itemId,
        parentToolUseId: parent,
        text: str(block.thinking) ?? '',
      };
      const key = draftKey(parent, messageId, start + offset);
      if (state.drafts[key] !== undefined) item.draftKey = key;
      added.push(item);
    } else if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
      added.push({
        kind: 'tool',
        id: itemId,
        parentToolUseId: parent,
        toolUseId: str(block.id) ?? itemId,
        name: str(block.name) ?? 'tool',
        input: block.input ?? {},
      });
    } else if (block.type === 'advisor_tool_result') {
      // The advisor answers inside the assistant message, not in a later user message.
      const toolUseId = str(block.tool_use_id);
      if (toolUseId === undefined) return;
      const isError = isObject(block.content) && str(block.content.type)?.endsWith('_error') === true;
      // Its answer is encrypted for the model alone, so only the fact that it answered is kept.
      if (toolResults === state.toolResults) toolResults = writableToolResults(toolResults);
      toolResults[toolUseId] = { content: isError ? block.content : '', isError };
    }
  });
  return {
    ...state,
    items: added.length === 0 ? state.items : appendItems(state.items, added),
    drafts,
    toolResults,
    advisorModel: advisorModelOf(inner.usage) ?? state.advisorModel,
    active: { ...state.active, [scope]: { messageId, blocks: delivered } },
  };
}

function reduceStreamEvent(state: SessionState, parent: string | null, event: Loose): SessionState {
  const scope = scopeOf(parent);
  if (event.type === 'message_start') {
    const messageId = isObject(event.message) ? str(event.message.id) : undefined;
    if (messageId === undefined || state.active[scope]?.messageId === messageId) return state;
    return { ...state, active: { ...state.active, [scope]: { messageId, blocks: 0 } } };
  }
  if (event.type === 'message_delta') {
    const advisorModel = advisorModelOf(event.usage) ?? state.advisorModel;
    return advisorModel === state.advisorModel ? state : { ...state, advisorModel };
  }
  const current = state.active[scope];
  const index = typeof event.index === 'number' ? event.index : undefined;
  if (current === undefined || index === undefined) return state;
  const key = draftKey(parent, current.messageId, index);
  const base = { parentToolUseId: parent, messageId: current.messageId, index };

  if (event.type === 'content_block_start') {
    const block = isObject(event.content_block) ? event.content_block : {};
    let draft: Draft;
    if (block.type === 'thinking') draft = { ...base, type: 'thinking', text: str(block.thinking) ?? '' };
    else if (block.type === 'text') draft = { ...base, type: 'text', text: str(block.text) ?? '' };
    else if (str(block.name) !== undefined) {
      draft = { ...base, type: 'tool', text: '', toolUseId: str(block.id), name: str(block.name), inputJson: '' };
    } else return state;
    return { ...state, drafts: { ...state.drafts, [key]: draft } };
  }

  if (event.type === 'content_block_delta') {
    const delta = isObject(event.delta) ? event.delta : {};
    const prev = state.drafts[key];
    let next: Draft | undefined;
    if (delta.type === 'text_delta') {
      next = { ...(prev ?? { ...base, type: 'text', text: '' }), text: (prev?.text ?? '') + (str(delta.text) ?? '') };
    } else if (delta.type === 'thinking_delta') {
      const text = (prev?.text ?? '') + (str(delta.thinking) ?? '');
      next = { ...(prev ?? { ...base, type: 'thinking', text: '' }), text };
    } else if (delta.type === 'input_json_delta') {
      const inputJson = (prev?.inputJson ?? '') + (str(delta.partial_json) ?? '');
      next = { ...(prev ?? { ...base, type: 'tool', text: '' }), inputJson };
    }
    return next === undefined ? state : { ...state, drafts: { ...state.drafts, [key]: next } };
  }
  return state;
}

function reduceResult(state: SessionState, id: string, message: Loose): SessionState {
  const cleared: SessionState = { ...state, drafts: {}, active: {} };
  const failed = message.is_error === true || (message.subtype !== undefined && message.subtype !== 'success');
  if (!failed) return cleared;
  // Stop ends the turn with an error result right after the CLI's own interruption marker; that is the user's choice, not a failure to report.
  const last = cleared.items.at(-1);
  if (last?.kind === 'user' && last.text.startsWith('[Request interrupted by user')) return cleared;
  const errors = Array.isArray(message.errors) ? message.errors.filter((e) => typeof e === 'string') : [];
  const lines = [startupFailureText(str(message.startup_failure_reason)), ...errors].filter(Boolean);
  if (lines.length === 0)
    lines.push(str(message.result) ?? `The turn ended with ${str(message.subtype) ?? 'an error'}.`);
  const item: TranscriptItem = { kind: 'error', id, parentToolUseId: null, text: lines.join('\n') };
  return { ...cleared, items: appendItems(cleared.items, [item]) };
}

function usageOf(value: unknown): TaskRun['usage'] {
  if (!isObject(value)) return undefined;
  const { total_tokens, tool_uses, duration_ms } = value;
  if (typeof total_tokens !== 'number' || typeof tool_uses !== 'number' || typeof duration_ms !== 'number') {
    return undefined;
  }
  return { totalTokens: total_tokens, toolUses: tool_uses, durationMs: duration_ms };
}

function runStatusOf(status: unknown): TaskRunStatus | undefined {
  if (status === 'completed' || status === 'failed') return status;
  if (status === 'stopped' || status === 'killed') return 'stopped';
  if (status === 'running' || status === 'pending' || status === 'paused') return 'running';
  return undefined;
}

function putTaskRun(state: SessionState, taskId: string, patch: Partial<TaskRun>): SessionState {
  const prev = state.taskRuns[taskId];
  const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  const run: TaskRun = { taskId, description: '', status: 'running', ...prev, ...defined };
  return { ...state, taskRuns: { ...state.taskRuns, [taskId]: run } };
}

// The `task_*` edge events; `background_tasks_changed` stays a separate level signal the SDK says not to correlate with them.
function reduceTaskEvent(state: SessionState, message: Loose): SessionState {
  const taskId = str(message.task_id);
  if (taskId === undefined || taskId === '') return state;
  const runId = str(message.run_id);
  const shown = state.taskRuns[taskId]?.runId;
  // Run ids sort in the order the runs opened, so a frame naming an earlier run than the one shown is late.
  if (runId !== undefined && shown !== undefined && runId < shown) return state;
  const next = applyTaskEvent(state, taskId, message);
  const run = next.taskRuns[taskId];
  if (runId === undefined || run === undefined || run.runId === runId) return next;
  return { ...next, taskRuns: { ...next.taskRuns, [taskId]: { ...run, runId } } };
}

function applyTaskEvent(state: SessionState, taskId: string, message: Loose): SessionState {
  switch (message.subtype) {
    case 'task_started': {
      // A resumed run starts without the last run's outcome, but may carry no prompt of its own, so the earlier one stays.
      const prev = state.taskRuns[taskId];
      const base = prev
        ? { ...state, taskRuns: { ...state.taskRuns, [taskId]: { ...prev, summary: undefined, error: undefined } } }
        : state;
      return putTaskRun(base, taskId, {
        toolUseId: str(message.tool_use_id),
        taskType: str(message.task_type),
        description: str(message.description),
        subagentType: str(message.subagent_type),
        workflowName: str(message.workflow_name),
        prompt: str(message.prompt),
        backgrounded: typeof message.is_backgrounded === 'boolean' ? message.is_backgrounded : undefined,
        ambient: message.ambient === true || message.skip_transcript === true ? true : undefined,
        status: 'running',
      });
    }
    case 'task_progress':
      return putTaskRun(state, taskId, {
        toolUseId: str(message.tool_use_id),
        description: str(message.description),
        subagentType: str(message.subagent_type),
        summary: str(message.summary),
        usage: usageOf(message.usage),
      });
    case 'task_updated': {
      if (state.taskRuns[taskId] === undefined || !isObject(message.patch)) return state;
      return putTaskRun(state, taskId, {
        status: runStatusOf(message.patch.status),
        description: str(message.patch.description),
        error: str(message.patch.error),
        backgrounded: typeof message.patch.is_backgrounded === 'boolean' ? message.patch.is_backgrounded : undefined,
      });
    }
    case 'task_notification':
      return putTaskRun(state, taskId, {
        toolUseId: str(message.tool_use_id),
        status: runStatusOf(message.status) ?? 'completed',
        summary: str(message.summary),
        usage: usageOf(message.usage),
        ambient: message.ambient === true || message.skip_transcript === true ? true : undefined,
      });
    default:
      return state;
  }
}

function effortOf(message: Loose, state: SessionState): EffortLevel | null {
  if (message.effort === null) return null;
  const effort = EffortLevelSchema.safeParse(message.effort);
  return effort.success ? effort.data : state.effort;
}

function defaultEffortOf(message: Loose, state: SessionState): SessionState['defaultEffort'] {
  const reported = isObject(message.defaultEffort) ? message.defaultEffort : undefined;
  const level = EffortLevelSchema.safeParse(reported?.level);
  if (!reported || !level.success) return state.defaultEffort;
  return { model: str(reported.model) ?? null, level: level.data };
}

function reduceSystem(state: SessionState, id: string, message: Loose): SessionState {
  switch (message.subtype) {
    case 'init': {
      const mode = PermissionModeSchema.safeParse(message.permissionMode);
      return {
        ...state,
        model: str(message.model) ?? state.model,
        permissionMode: mode.success ? mode.data : state.permissionMode,
        effort: effortOf(message, state),
      };
    }
    case 'status': {
      const mode = PermissionModeSchema.safeParse(message.permissionMode);
      return {
        ...state,
        permissionMode: mode.success ? mode.data : state.permissionMode,
        model: str(message.model) ?? state.model,
        effort: effortOf(message, state),
        defaultEffort: defaultEffortOf(message, state),
      };
    }
    case 'session_state_changed': {
      const next = message.state;
      return next === 'idle' || next === 'running' || next === 'requires_action' ? { ...state, state: next } : state;
    }
    case 'background_tasks_changed': {
      const tasks = Array.isArray(message.tasks) ? message.tasks.filter(isObject) : [];
      return {
        ...state,
        tasks: tasks.map((t) => ({
          taskId: str(t.task_id) ?? '',
          taskType: str(t.task_type) ?? '',
          description: str(t.description) ?? '',
          subagentType: str(t.subagent_type),
          parentTaskId: str(t.parent_task_id),
          ambient: t.ambient === true ? true : undefined,
        })),
      };
    }
    case 'task_started':
    case 'task_progress':
    case 'task_updated':
    case 'task_notification':
      return reduceTaskEvent(state, message);
    case 'commands_changed':
      return Array.isArray(message.commands) ? { ...state, commands: message.commands as SlashCommand[] } : state;
    case 'compact_boundary': {
      if (state.items.some((item) => item.id === id)) return state;
      const meta = isObject(message.compact_metadata) ? message.compact_metadata : {};
      const item: TranscriptItem = {
        kind: 'compaction',
        id,
        parentToolUseId: null,
        trigger: str(meta.trigger) ?? null,
        preTokens: typeof meta.pre_tokens === 'number' ? meta.pre_tokens : null,
      };
      return { ...state, items: appendItems(state.items, [item]) };
    }
    default:
      return state;
  }
}

// `history` and `sdk` events both land here, so a transcript loaded from disk and one streamed live build the same items.
function reduceMessage(state: SessionState, seq: number, message: Loose): SessionState {
  const id = str(message.uuid) ?? `seq-${seq}`;
  const parent = str(message.parent_tool_use_id) ?? null;
  const inner = isObject(message.message) ? message.message : {};
  switch (message.type) {
    case 'user':
      return reduceUser(state, id, parent, message);
    case 'assistant':
      return reduceAssistant(state, id, parent, inner);
    case 'stream_event':
      return isObject(message.event) ? reduceStreamEvent(state, parent, message.event) : state;
    case 'result':
      return reduceResult(state, id, message);
    case 'system':
      // A stored system entry carries its fields either on the entry or inside `message`.
      return reduceSystem(state, id, message.subtype === undefined ? inner : message);
    case 'rate_limit_event':
      return reduceRateLimit(state, id, message);
    default:
      return state;
  }
}

// Only a refusal is shown: `allowed` and `allowed_warning` arrive on ordinary turns and only move the usage ring.
function reduceRateLimit(state: SessionState, id: string, message: Loose): SessionState {
  const info = isObject(message.rate_limit_info) ? message.rate_limit_info : {};
  if (info.status !== 'rejected') return state;
  const type = str(info.rateLimitType);
  const window =
    type === undefined
      ? null
      : type in CLAUDE_USAGE_WINDOW_LABELS
        ? CLAUDE_USAGE_WINDOW_LABELS[type as keyof typeof CLAUDE_USAGE_WINDOW_LABELS]
        : type;
  // The event gives the reset in epoch seconds.
  const resetsAt = typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : null;
  const item: TranscriptItem = { kind: 'rate_limit', id, parentToolUseId: null, window, resetsAt };
  return { ...state, items: appendItems(state.items, [item]) };
}

function mcpFailureText(server: McpServerFailure): string {
  if (server.status === 'pending') return `MCP server ${server.name} did not connect within 30 seconds.`;
  return `MCP server ${server.name} failed to start${server.error ? `: ${server.error}` : '.'}`;
}

export function reduceSession(state: SessionState, event: LogEvent): SessionState {
  // A resumed stream can repeat events the state already holds; applying one twice would duplicate text.
  if (event.type !== 'reset' && event.seq <= state.lastSeq) return state;
  switch (event.type) {
    case 'reset':
      return event.earlierBefore === undefined
        ? initialSessionState
        : { ...initialSessionState, earlierBefore: event.earlierBefore };
    case 'history':
    case 'sdk': {
      const next = reduceMessage(state, event.seq, event.message as unknown as Loose);
      return { ...next, lastSeq: event.seq };
    }
    case 'capabilities':
      return {
        ...state,
        commands: event.commands,
        terminalCommands: event.terminalCommands,
        models: event.models,
        lastSeq: event.seq,
      };
    case 'request': {
      const requests = state.requests.filter((r) => r.requestId !== event.request.requestId);
      return { ...state, requests: [...requests, event.request], lastSeq: event.seq };
    }
    case 'request_resolved':
      return {
        ...state,
        requests: state.requests.filter((r) => r.requestId !== event.requestId),
        lastSeq: event.seq,
      };
    case 'mcp_failures': {
      const items: TranscriptItem[] = event.servers.map((server) => ({
        kind: 'error',
        id: `mcp-${event.seq}-${server.name}`,
        parentToolUseId: null,
        text: mcpFailureText(server),
      }));
      return { ...state, items: appendItems(state.items, items), lastSeq: event.seq };
    }
  }
}

/** Folds `reduceSession` over `events`, appending in place to the arrays it copied itself so a long replay stays linear. */
export function reduceSessionBatch(state: SessionState, events: readonly LogEvent[]): SessionState {
  batchActive = true;
  try {
    let next = state;
    for (const event of events) next = reduceSession(next, event);
    return next;
  } finally {
    batchActive = false;
    ownedItems = null;
    ownedToolResults = null;
    ownedUserIds = null;
  }
}
