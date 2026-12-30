import type {
  CanUseTool,
  HookCallback,
  ModelInfo,
  Options,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKMessage,
  SDKRateLimitInfo,
  SDKUserMessage,
  SlashCommand,
  query as sdkQuery,
} from '@anthropic-ai/claude-agent-sdk';
import {
  type EffortLevel,
  EffortLevelSchema,
  type PermissionMode,
  type ResolveRequestBody,
  type SessionRunState,
} from '@arcremote/shared/api';
import type { McpServerFailure, PendingRequest, RequestOutcome } from '@arcremote/shared/events';
import { claudeChildEnv, claudeOwner, CLAUDE_OWNER_ENV } from '../child-env';
import {
  putKnownModels,
  putKnownTerminalCommands,
  putTaskEvent,
  putThinkingSummary,
  setWebSessionEffort,
  setWebSessionLastTurn,
  setWebSessionModel,
  setWebSessionPermissionMode,
  setWebSessionTurnOpen,
  type ArcremoteDb,
} from '../db';
import { findPidsByEnv, stopPids } from '../proc';
import type { SessionLog } from './session-log';
import { ThinkingTracker } from './thinking';

export type QueryFn = typeof sdkQuery;

/** A failure the routes answer with `{ code, message }` and `status`; `message` is shown to the user as written. */
export class SessionError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'SessionError';
  }
}

export interface LiveSessionOptions {
  db: ArcremoteDb;
  sessionId: string;
  dir: string;
  log: SessionLog;
  /** `create` starts a new transcript under `sessionId`; `resume` continues the stored one. */
  start: 'create' | 'resume';
  permissionMode: PermissionMode;
  model?: string | null;
  effort?: EffortLevel | null;
  claudeBin?: string;
  clientApp: string;
  query: QueryFn;
  /** The machine id, tagged on Claude Code and its tools so they can be found and stopped with the session. */
  machineId: string;
  onRateLimit?: (info: SDKRateLimitInfo) => void;
  /** Called with every command list the process reports, so a new chat in the same folder can offer it. */
  onCommands?: (commands: SlashCommand[]) => void;
  /** Called when what the session list shows of this session changes: run state, an open request, a finished turn. */
  onChange?: () => void;
  logLine?: (line: string) => void;
}

interface Pending {
  request: PendingRequest;
  input: Record<string, unknown>;
  suggestions: PermissionUpdate[] | undefined;
  settle: (outcome: RequestOutcome, result: PermissionResult) => void;
}

// The `prompt` of a streaming-input `Query`: user turns are pushed here and the CLI reads them as it becomes ready.
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private wake: (() => void) | undefined;
  private ended = false;

  push(message: SDKUserMessage): void {
    this.items.push(message);
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    while (true) {
      const next = this.items.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = undefined;
    }
  }
}

const CLOSE_WAIT_MS = 5_000;
const INTERRUPT_WAIT_MS = 5_000;
// How long a CLI sent SIGTERM while a request waits gets to exit before its stdin is ended instead.
const SIGNAL_WAIT_MS = 2_000;
// How long processes a session started get after a SIGTERM before SIGKILL.
const STOP_GRACE_MS = 3_000;
const MCP_CONNECT_WAIT_MS = 30_000;
const MCP_POLL_MS = 1_000;

// The SDK has no option to silence this; `canUseTool` must stay set because the mode can leave bypass mid-session.
const CAN_USE_TOOL_SHADOWED = 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED';
const emitWarning = process.emitWarning.bind(process) as (...args: unknown[]) => void;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const code = (rest[0] as { code?: unknown } | null | undefined)?.code;
  // The same code also flags bare `allowedTools` entries, a real gap that must still be reported.
  if (code === CAN_USE_TOOL_SHADOWED && String(warning).includes("'bypassPermissions'")) return;
  emitWarning(warning, ...rest);
}) as typeof process.emitWarning;

/** The error result for a turn that ended without one because its process was stopped; synthetic, so it carries no uuid or session id yet. */
export function turnCutOffResult(): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['This turn was cut off when its Claude Code process was stopped. Send a message to continue.'],
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class LiveSession {
  readonly sessionId: string;
  readonly dir: string;
  readonly log: SessionLog;
  readonly startedAt = Date.now();
  /** Resolves once the `Query` has ended and every pending request has been cancelled. */
  readonly closed: Promise<void>;

  private readonly db: ArcremoteDb;
  private readonly query: Query;
  private readonly input = new InputQueue();
  private readonly pending = new Map<string, Pending>();
  private readonly thinking = new ThinkingTracker();
  private readonly logLine: (line: string) => void;
  private readonly owner: string;
  private readonly onRateLimit: (info: SDKRateLimitInfo) => void;
  private readonly onCommands: (commands: SlashCommand[]) => void;
  private readonly onChange: () => void;
  private runState: SessionRunState = 'idle';
  private liveTasks = 0;
  // Ambient tasks included: the viewer lists them too, so an exit must clear the list whenever it was not empty.
  private listedTasks = 0;
  private activityAt = Date.now();
  private first: string | undefined;
  // True from a send until its `result`: a process that dies in between leaves a turn the user must hear about.
  private turnOpen = false;
  private exited = false;
  private commands: SlashCommand[] = [];
  private models: ModelInfo[] = [];
  private effort: EffortLevel | null;
  private model: string | null;
  // The last default level logged, so a turn on the same default adds nothing to the log.
  private loggedDefaultEffort: string | undefined;
  private terminalCommands: string[] = [];
  private resolveClosed: () => void = () => {};
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private pid: number | undefined;

  constructor(options: LiveSessionOptions) {
    this.sessionId = options.sessionId;
    this.dir = options.dir;
    this.log = options.log;
    this.db = options.db;
    this.effort = options.effort ?? null;
    this.model = options.model ?? null;
    this.logLine = options.logLine ?? (() => {});
    this.owner = claudeOwner(options.machineId, options.sessionId);
    this.onRateLimit = options.onRateLimit ?? (() => {});
    this.onCommands = options.onCommands ?? (() => {});
    this.onChange = options.onChange ?? (() => {});
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });

    const queryOptions: Options & {
      onProcessSpawned: (pid: number) => void;
      onProcessExit: () => void;
    } = {
      // Not in the SDK's types (0.3.358): its local spawn reports the CLI's pid and exit through these.
      onProcessSpawned: (pid) => {
        this.pid = pid;
      },
      onProcessExit: () => {
        this.pid = undefined;
      },
      cwd: options.dir,
      ...(options.start === 'create' ? { sessionId: options.sessionId } : { resume: options.sessionId }),
      ...(options.claudeBin ? { pathToClaudeCodeExecutable: options.claudeBin } : {}),
      includePartialMessages: true,
      forwardSubagentText: true,
      perTaskStopAffordance: true,
      canUseTool: this.canUseTool,
      permissionMode: options.permissionMode,
      allowDangerouslySkipPermissions: true,
      thinking: { type: 'adaptive', display: 'summarized' },
      toolConfig: { askUserQuestion: { previewFormat: 'markdown' } },
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      hooks: { Stop: [{ hooks: [this.onStopHook] }] },
      env: claudeChildEnv(this.owner, {
        CLAUDE_AGENT_SDK_CLIENT_APP: options.clientApp,
        // The SDK swallows `session_state_changed` unless this is set, and `state` is read from those messages.
        CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
        // Without it most startup failures exit on stderr alone and no `result` carries `startup_failure_reason`.
        CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1',
      }),
      stderr: (data) => this.logLine(`claude ${this.sessionId}: ${data.trimEnd()}`),
    };
    this.query = options.query({ prompt: this.input, options: queryOptions });
    void this.consume();
    void this.announceCapabilities();
    // An adopted log would keep the model it held before a change made while stopped until the first turn's `init`.
    if (this.model !== null)
      this.appendSynthetic({ type: 'system', subtype: 'status', status: null, model: this.model });
    // The CLI reports no effort of its own, so an adopted log would keep the level it held before a change made while stopped.
    this.appendSynthetic({ type: 'system', subtype: 'status', status: null, effort: this.effort });
  }

  /** The text of the first message sent through this process; the session list shows it until the transcript exists. */
  get firstText(): string {
    return this.first ?? '';
  }

  get state(): SessionRunState {
    return this.runState;
  }

  get hasPendingRequest(): boolean {
    return this.pending.size > 0;
  }

  get hasLiveTasks(): boolean {
    return this.liveTasks > 0;
  }

  /** When the session last did something: a send, a state change, a request raised or answered, a task change. */
  get lastActivityAt(): number {
    return this.activityAt;
  }

  /** True from `close()` or the process's exit on: the session takes no more work, though the manager may still hold it. */
  get closing(): boolean {
    return this.exited || this.closeTimer !== undefined;
  }

  /** Appends the user turn to the log, hands it to the `Query` and returns its uuid. */
  send(text: string, images: { mediaType: string; bytes: Uint8Array }[], priority?: 'now'): string {
    this.assertLive();
    const uuid = crypto.randomUUID();
    const message = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          ...images.map((image) => ({
            type: 'image',
            source: { type: 'base64', media_type: image.mediaType, data: Buffer.from(image.bytes).toString('base64') },
          })),
          { type: 'text', text },
        ],
      },
      parent_tool_use_id: null,
      uuid,
      origin: { kind: 'human' },
      session_id: this.sessionId,
      ...(priority ? { priority } : {}),
    } as SDKUserMessage;
    this.first ??= text;
    this.activityAt = Date.now();
    setWebSessionLastTurn(this.db, this.sessionId, this.activityAt);
    if (!this.turnOpen) setWebSessionTurnOpen(this.db, this.sessionId, true);
    this.turnOpen = true;
    // The CLI reports `running` only once it picks the turn up; until then the session must not look idle.
    if (this.runState === 'idle') this.runState = 'running';
    this.log.append({ type: 'sdk', message });
    this.input.push(message);
    this.onChange();
    return uuid;
  }

  /** Cuts the running turn for this message, as Enter does in the CLI; returns its uuid. */
  async sendNow(text: string, images: { mediaType: string; bytes: Uint8Array }[]): Promise<string> {
    this.assertLive();
    if (this.runState === 'idle') return this.send(text, images);
    // A `now` cut leaves an open request's canUseTool promise hanging; only the interrupt settles it.
    if (!this.hasPendingRequest && (await this.backgroundTasks())) {
      // Read through the getter: the turn may have ended during the await, which narrowing cannot see.
      if (this.state === 'idle') return this.send(text, images);
      if (!this.hasPendingRequest) return this.send(text, images, 'now');
    }
    await this.interrupt();
    return this.send(text, images);
  }

  /** Moves running tools to the background so they outlive a cut turn; false when the session disables background tasks. */
  private async backgroundTasks(): Promise<boolean> {
    try {
      await this.query.backgroundTasks();
      return true;
    } catch (err) {
      this.logLine(`arcremote-session: ${this.sessionId} could not background tasks: ${errorText(err)}`);
      return false;
    }
  }

  /** Stops the running turn; a CLI that doesn't within `INTERRUPT_WAIT_MS` has its session closed instead. */
  async interrupt(): Promise<void> {
    this.assertLive();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), INTERRUPT_WAIT_MS);
    });
    try {
      if ((await Promise.race([this.query.interrupt().then(() => 'done' as const), late])) === 'done') return;
    } finally {
      clearTimeout(timer);
    }
    this.logLine(`arcremote-session: ${this.sessionId} did not stop its turn in ${INTERRUPT_WAIT_MS} ms; closing it`);
    void this.close();
    throw new SessionError(
      'interrupt_timeout',
      504,
      'Claude Code did not stop the turn in time, so the session was closed. Send your message again.',
    );
  }

  /** Returns the mode the SDK reports as in effect, which can differ from the one asked for. */
  async setPermissionMode(mode: PermissionMode): Promise<PermissionMode> {
    this.assertLive();
    const answer = await this.query.setPermissionMode(mode);
    const effective = answer?.mode ?? mode;
    setWebSessionPermissionMode(this.db, this.sessionId, effective);
    // The CLI reports no change it was asked for, and a viewer that reconnects reads the mode from the log.
    this.appendSynthetic({ type: 'system', subtype: 'status', status: null, permissionMode: effective });
    this.onChange();
    return effective;
  }

  /** `effort` undefined keeps the session's level; null goes to the new model's default. */
  async setModel(model: string, effort?: EffortLevel | null): Promise<{ model: string; effort: EffortLevel | null }> {
    this.assertLive();
    await this.query.setModel(model);
    this.model = model;
    setWebSessionModel(this.db, this.sessionId, model);
    this.appendSynthetic({ type: 'system', subtype: 'status', status: null, model });
    this.onChange();
    // A model switch may fall back to that model's saved effort, so the level is always sent after it.
    const next = effort === undefined ? this.effort : effort;
    if (next === null && effort === undefined) return { model, effort: null };
    try {
      await this.setEffort(next);
    } catch (err) {
      this.logLine(`arcremote-session: ${this.sessionId} could not set effort after a model change: ${errorText(err)}`);
    }
    return { model, effort: this.effort };
  }

  /** Null goes back to the model's default effort. */
  async setEffort(effort: EffortLevel | null): Promise<EffortLevel | null> {
    this.assertLive();
    await this.query.applyFlagSettings({ effortLevel: effort });
    this.effort = effort;
    setWebSessionEffort(this.db, this.sessionId, effort);
    this.appendSynthetic({ type: 'system', subtype: 'status', status: null, effort });
    this.onChange();
    return effort;
  }

  async stopTask(taskId: string): Promise<void> {
    this.assertLive();
    await this.query.stopTask(taskId);
  }

  contextUsage(): ReturnType<Query['getContextUsage']> {
    this.assertLive();
    return this.query.getContextUsage();
  }

  resolveRequest(requestId: string, body: ResolveRequestBody): void {
    const pending = this.pending.get(requestId);
    if (pending === undefined) {
      throw new SessionError('request_not_found', 404, 'This request was already answered or no longer exists.');
    }
    const { request, input } = pending;
    if ('answers' in body) {
      if (request.kind !== 'question') {
        throw new SessionError('request_kind_mismatch', 400, 'This request needs an approval decision, not answers.');
      }
      if (Object.keys(body.answers).length === 0) {
        pending.settle('deny', { behavior: 'deny', message: 'The user did not answer.', toolUseID: request.toolUseID });
        return;
      }
      pending.settle('answered', {
        behavior: 'allow',
        updatedInput: {
          ...input,
          answers: body.answers,
          ...(body.annotations ? { annotations: body.annotations } : {}),
        },
        toolUseID: request.toolUseID,
      });
      return;
    }
    if (body.decision === 'deny') {
      const message = body.message?.trim() || 'The user denied this action.';
      pending.settle('deny', { behavior: 'deny', message, toolUseID: request.toolUseID });
      return;
    }
    if (request.kind === 'question') {
      throw new SessionError('request_kind_mismatch', 400, 'This question needs answers, not an approval decision.');
    }
    const always = body.decision === 'allow_always' && request.canAlwaysAllow;
    pending.settle(always ? 'allow_always' : 'allow', {
      behavior: 'allow',
      updatedInput: input,
      ...(always ? { updatedPermissions: pending.suggestions } : {}),
      toolUseID: request.toolUseID,
    });
  }

  /** Stops the process. A turn in flight is cut; the transcript on disk keeps what the CLI already wrote. */
  close(): Promise<void> {
    if (!this.exited && this.closeTimer === undefined) {
      // `closed` should follow the end of the message stream; the timer covers a `Query` that never ends it.
      this.closeTimer = setTimeout(() => this.finish(undefined), CLOSE_WAIT_MS);
      // A CLI whose stdin ends while a request waits records it as refused; a signal leaves it unanswered, so the next run asks again.
      if (this.hasPendingRequest && this.signalProcess()) {
        setTimeout(() => {
          if (!this.exited) this.endProcess();
        }, SIGNAL_WAIT_MS);
      } else {
        this.endProcess();
      }
    }
    return this.closed;
  }

  private endProcess(): void {
    this.input.end();
    try {
      this.query.close();
    } catch (err) {
      this.logLine(`arcremote-session: closing ${this.sessionId} failed: ${errorText(err)}`);
    }
  }

  private signalProcess(): boolean {
    if (this.pid === undefined) return false;
    try {
      process.kill(this.pid, 'SIGTERM');
      return true;
    } catch (err) {
      this.logLine(`arcremote-session: could not signal ${this.sessionId}: ${errorText(err)}`);
      return false;
    }
  }

  private assertLive(): void {
    if (this.closing) {
      throw new SessionError('session_not_live', 409, 'This session is not running. Send a message to start it again.');
    }
  }

  private readonly canUseTool: CanUseTool = (toolName, input, options) => {
    const cancelled: PermissionResult = {
      behavior: 'deny',
      message: 'The request was cancelled.',
      toolUseID: options.toolUseID,
    };
    if (options.signal.aborted || this.exited) return Promise.resolve(cancelled);
    const suggestions = options.suggestions;
    const request: PendingRequest = {
      requestId: crypto.randomUUID(),
      kind: toolName === 'AskUserQuestion' ? 'question' : 'approval',
      toolUseID: options.toolUseID,
      toolName,
      input,
      title: options.title,
      displayName: options.displayName,
      description: options.description,
      decisionReason: options.decisionReason,
      defaultToNo: options.defaultToNo,
      canAlwaysAllow: suggestions !== undefined && suggestions.length > 0 && options.suppressAlwaysAllowRule !== true,
      agentID: options.agentID,
    };
    return new Promise<PermissionResult>((resolve) => {
      const onAbort = () => this.pending.get(request.requestId)?.settle('cancelled', cancelled);
      const settle = (outcome: RequestOutcome, result: PermissionResult) => {
        // Removed before anything else, so a second answer to the same request finds nothing.
        if (!this.pending.delete(request.requestId)) return;
        this.activityAt = Date.now();
        options.signal.removeEventListener('abort', onAbort);
        this.log.append({ type: 'request_resolved', requestId: request.requestId, outcome });
        this.onChange();
        resolve(result);
      };
      this.pending.set(request.requestId, { request, input, suggestions, settle });
      this.activityAt = Date.now();
      options.signal.addEventListener('abort', onAbort, { once: true });
      this.log.append({ type: 'request', request });
      this.onChange();
    });
  };

  private async announceCapabilities(): Promise<void> {
    try {
      const init = await this.query.initializationResult();
      if (this.exited) return;
      this.commands = init.commands;
      this.onCommands(init.commands);
      this.models = init.models;
      if (init.models.length > 0) putKnownModels(this.db, init.models);
      this.appendCapabilities();
    } catch (err) {
      // A process that fails to start reports through its `result` message; this rejection carries nothing more.
      this.logLine(`arcremote-session: ${this.sessionId} did not initialize: ${errorText(err)}`);
      return;
    }
    await this.reportMcpFailures();
  }

  /** Waits for the MCP servers to settle, then logs the ones that failed or are still connecting; one awaiting a login is left to `/mcp`. */
  private async reportMcpFailures(): Promise<void> {
    const deadline = Date.now() + MCP_CONNECT_WAIT_MS;
    try {
      let servers = await this.query.mcpServerStatus();
      while (servers.some((s) => s.status === 'pending') && Date.now() < deadline && !this.exited) {
        await Bun.sleep(MCP_POLL_MS);
        if (this.exited) return;
        servers = await this.query.mcpServerStatus();
      }
      if (this.exited) return;
      const failures: McpServerFailure[] = [];
      for (const server of servers) {
        if (server.status === 'failed' || server.status === 'pending') {
          failures.push({ name: server.name, status: server.status, error: server.error ?? null });
        }
      }
      if (failures.length > 0) this.log.append({ type: 'mcp_failures', servers: failures });
    } catch (err) {
      if (!this.exited)
        this.logLine(`arcremote-session: ${this.sessionId} could not read MCP status: ${errorText(err)}`);
    }
  }

  private appendCapabilities(): void {
    this.log.append({
      type: 'capabilities',
      commands: this.commands,
      terminalCommands: this.terminalCommands,
      models: this.models,
    });
  }

  private async consume(): Promise<void> {
    let failure: unknown;
    try {
      for await (const message of this.query) {
        // A later process may already own this log, so nothing from this one may reach it after the exit.
        if (this.exited) break;
        this.onMessage(message);
      }
    } catch (err) {
      failure = err ?? new Error('Claude Code stopped unexpectedly.');
    }
    // An error raised by a deliberate close is the close itself, not a failed turn.
    this.finish(this.closeTimer === undefined ? failure : undefined);
  }

  private onMessage(message: SDKMessage): void {
    switch (message.type) {
      case 'stream_event':
        this.thinking.onStreamEvent(message);
        this.log.append({ type: 'sdk', message });
        return;
      case 'assistant': {
        const { message: filled, summary } = this.thinking.fill(message);
        if (summary !== undefined && filled.parent_tool_use_id === null) {
          putThinkingSummary(this.db, this.sessionId, summary);
        }
        this.log.append({ type: 'sdk', message: filled });
        this.log.coalesce(filled);
        return;
      }
      case 'result':
        setWebSessionLastTurn(this.db, this.sessionId, Date.now());
        if (this.turnOpen) setWebSessionTurnOpen(this.db, this.sessionId, false);
        this.turnOpen = false;
        this.log.append({ type: 'sdk', message });
        this.log.coalesce(message);
        // The finished turn moved the session's summary and its place in the list.
        this.onChange();
        return;
      case 'system':
        this.onSystem(message);
        this.log.append({ type: 'sdk', message });
        if (message.subtype === 'compact_boundary') this.log.startAtCompaction(message);
        return;
      case 'rate_limit_event':
        this.onRateLimit(message.rate_limit_info);
        this.log.append({ type: 'sdk', message });
        return;
      default:
        this.log.append({ type: 'sdk', message });
    }
  }

  private onSystem(message: Extract<SDKMessage, { type: 'system' }>): void {
    if (message.subtype === 'session_state_changed') {
      if (message.state === this.runState) return;
      this.activityAt = Date.now();
      this.runState = message.state;
      this.onChange();
    } else if (message.subtype === 'background_tasks_changed') {
      // An ambient task (a watcher) is not activity; counting it would keep an unused process alive forever.
      const liveTasks = message.tasks.filter((task) => task.ambient !== true).length;
      if (liveTasks !== this.liveTasks) this.activityAt = Date.now();
      this.liveTasks = liveTasks;
      this.listedTasks = message.tasks.length;
    } else if (
      message.subtype === 'task_started' ||
      message.subtype === 'task_progress' ||
      message.subtype === 'task_updated' ||
      message.subtype === 'task_notification'
    ) {
      putTaskEvent(this.db, this.sessionId, message);
    } else if (message.subtype === 'commands_changed') {
      this.commands = message.commands;
      this.onCommands(message.commands);
    } else if (message.subtype === 'init') {
      const terminal = message.terminal_slash_commands ?? [];
      if (terminal.join('\n') === this.terminalCommands.join('\n')) return;
      this.terminalCommands = terminal;
      putKnownTerminalCommands(this.db, terminal);
      // Only `init` names the terminal-only commands, and it can arrive after the first `capabilities` event.
      if (this.models.length > 0 || this.commands.length > 0) this.appendCapabilities();
    }
  }

  // Runs once, whether the process ended by itself, failed, or was closed.
  private finish(failure: unknown): void {
    if (this.exited) return;
    this.exited = true;
    clearTimeout(this.closeTimer);
    this.input.end();
    for (const pending of [...this.pending.values()]) {
      pending.settle('cancelled', {
        behavior: 'deny',
        message: 'The session was closed.',
        toolUseID: pending.request.toolUseID,
      });
    }
    if (failure !== undefined) {
      this.logLine(`arcremote-session: ${this.sessionId} ended with an error: ${errorText(failure)}`);
      // The CLI writes its own `result` for a turn it ends; one cut off by a crash gets this one so the user sees why.
      if (this.turnOpen) {
        this.appendSynthetic({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          errors: [errorText(failure)],
        });
      }
    } else if (this.turnOpen) {
      this.appendSynthetic(turnCutOffResult());
    }
    // Subscribers read the run state from the log, and no further message will move it off `running`.
    if (this.runState !== 'idle') {
      this.runState = 'idle';
      this.appendSynthetic({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
      this.onChange();
    }
    // The tasks died with the process, and nothing else will tell the viewer so.
    if (this.listedTasks > 0) {
      this.listedTasks = 0;
      this.appendSynthetic({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    }
    this.liveTasks = 0;
    // A turn cut by a crash already has its error result; the stored flag stays so a turn cut by a stop is reported when the session is reopened.
    if (failure !== undefined && this.turnOpen) {
      setWebSessionTurnOpen(this.db, this.sessionId, false);
      setWebSessionLastTurn(this.db, this.sessionId, Date.now());
    }
    this.turnOpen = false;
    // After a crash its background shells and MCP servers are orphans; a deliberate close leaves what the user started with nohup alone.
    if (failure === undefined) this.resolveClosed();
    else void this.stopLeftovers().finally(() => this.resolveClosed());
  }

  private async stopLeftovers(): Promise<void> {
    try {
      await stopPids(await findPidsByEnv(CLAUDE_OWNER_ENV, (value) => value === this.owner), STOP_GRACE_MS);
    } catch (err) {
      this.logLine(`arcremote-session: could not stop what ${this.sessionId} left running: ${errorText(err)}`);
    }
  }

  // Claude Code reports the level it ran a turn on only to hooks, and that level is the model's default while none is chosen.
  private readonly onStopHook: HookCallback = async (input) => {
    const level = input.hook_event_name === 'Stop' ? EffortLevelSchema.safeParse(input.effort?.level) : undefined;
    if (this.effort !== null || !level?.success) return {};
    const key = `${this.model ?? ''}:${level.data}`;
    if (key === this.loggedDefaultEffort) return {};
    this.loggedDefaultEffort = key;
    this.appendSynthetic({
      type: 'system',
      subtype: 'status',
      status: null,
      defaultEffort: { model: this.model, level: level.data },
    });
    return {};
  };

  private appendSynthetic(fields: Record<string, unknown>): void {
    const message = { ...fields, uuid: crypto.randomUUID(), session_id: this.sessionId } as unknown as SDKMessage;
    this.log.append({ type: 'sdk', message });
    this.log.coalesce(message);
  }
}
