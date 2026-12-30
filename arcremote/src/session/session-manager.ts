import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import {
  getSessionInfo,
  getSessionMessages,
  type ModelInfo,
  type Query,
  query,
  type SDKMessage,
  type SDKRateLimitInfo,
  type SDKUserMessage,
  type SessionMessage,
  type SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import {
  CLAUDE_USAGE_WINDOW_LABELS,
  type ClaudeUsageResponse,
  type EffortLevel,
  type PermissionMode,
  type Project,
  SESSIONS_CHANGED,
  type SessionRunState,
} from '@arcremote/shared/api';
import { claudeChildEnv, claudeOwner } from '../child-env';
import {
  type ArcremoteDb,
  type ClaudeUsageSample,
  getKnownModels,
  getKnownTerminalCommands,
  getWebSession,
  insertWebSession,
  putKnownModels,
  recordClaudeUsageSample,
  setWebSessionLastWrite,
} from '../db';
import type { GenerateScript } from '../deploy';
import { type HistoryReaders, loadHistory, loadHistoryBefore, readStoredEntry, sdkHistoryReaders } from './history';
import { imageAt, type StoredImage } from './image-refs';
import { LiveSession, type QueryFn, SessionError, turnCutOffResult } from './live-session';
import { SessionLog } from './session-log';

export { SessionError } from './live-session';

const IDLE_CLOSE_MS = 10 * 60_000;
const COLD_GRACE_MS = 5_000;
// Pictures of earlier stretches `historyBefore` returned, kept per session for the image route until no request has hit them for the TTL.
const STRETCH_IMAGES_MAX = 3;
const STRETCH_IMAGES_TTL_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 60_000;
// Each read starts a Claude Code process, so viewers polling the ring share one read per window.
export const USAGE_TTL_MS = 5 * 60_000;
// A folder's skills, commands and plugins change outside arcremote, so a probed list is read again after this.
const COMMANDS_TTL_MS = 5 * 60_000;
// While live sessions report rate limits the timer skips its probe, but the windows they don't report get read at least this often.
const USAGE_STALE_MS = 30 * 60_000;

type ClaudeUsage = Awaited<ReturnType<Query['usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET']>>;
type UsageWindow = { utilization: number | null; resets_at: string | null } | null | undefined;

const CLAUDE_USAGE_WINDOWS = Object.entries(CLAUDE_USAGE_WINDOW_LABELS) as [
  keyof typeof CLAUDE_USAGE_WINDOW_LABELS,
  string,
][];

/** A window's percent and reset time, or null when Claude Code reports no utilization for it. */
function readUsageWindow(w: UsageWindow): { percent: number; resetsAt: number | null } | null {
  if (!w || w.utilization === null) return null;
  const at = w.resets_at === null ? Number.NaN : Date.parse(w.resets_at);
  return { percent: w.utilization, resetsAt: Number.isNaN(at) ? null : at };
}

/** Keeps the windows Claude Code reports a utilization for, in plan order, then the model-scoped ones. */
export function claudeUsageResponse(usage: ClaudeUsage, checkedAt: number): ClaudeUsageResponse {
  const limits = usage.rate_limits_available ? usage.rate_limits : null;
  const windows: ClaudeUsageResponse['windows'] = [];
  const add = (label: string, w: UsageWindow) => {
    const read = readUsageWindow(w);
    if (read) windows.push({ label, usedPercent: read.percent, resetsAt: read.resetsAt });
  };
  if (limits) {
    for (const [key, label] of CLAUDE_USAGE_WINDOWS) add(label, limits[key]);
    for (const m of limits.model_scoped ?? []) add(`Weekly (${m.display_name})`, m);
  }
  return { available: limits !== null, plan: usage.subscription_type, windows, checkedAt, error: null };
}

/** The 5-hour and weekly windows of a read, or null for an account without plan limits. */
export function claudeUsageSample(usage: ClaudeUsage, checkedAt: number): ClaudeUsageSample | null {
  const limits = usage.rate_limits_available ? usage.rate_limits : null;
  if (limits === null) return null;
  const fiveHour = readUsageWindow(limits.five_hour);
  const weekly = readUsageWindow(limits.seven_day);
  if (!fiveHour && !weekly) return null;
  return {
    checkedAt,
    fiveHourPercent: fiveHour?.percent ?? null,
    fiveHourResetsAt: fiveHour?.resetsAt ?? null,
    weeklyPercent: weekly?.percent ?? null,
    weeklyResetsAt: weekly?.resetsAt ?? null,
  };
}

export interface SessionManagerOptions {
  db: ArcremoteDb;
  machineId: string;
  /** Undefined lets the SDK find Claude Code by itself (a source run). */
  claudeBin?: string;
  /** The value of `CLAUDE_AGENT_SDK_CLIENT_APP`, e.g. `arcremote/1.0.0`. */
  clientApp: string;
  log?: (line: string) => void;
  /** How long a live session must stay unused before `closeIdle` closes it. */
  idleMs?: number;
  /** How long the log of a session that is not live outlives its last subscriber, covering a reconnect. */
  coldGraceMs?: number;
  /** SDK entry points, replaceable so tests run without a Claude Code process. */
  sdk?: {
    query?: QueryFn;
    getSessionMessages?: typeof getSessionMessages;
    getSessionInfo?: typeof getSessionInfo;
    listSubagents?: HistoryReaders['listSubagents'];
    getSubagentMessages?: HistoryReaders['getSubagentMessages'];
    importSessionToStore?: HistoryReaders['importSessionToStore'];
  };
}

export interface EnsureLiveOptions {
  create?: { permissionMode: PermissionMode; model?: string | null; effort?: EffortLevel | null };
  force?: boolean;
}

export class SessionManager {
  /** Emits `SESSIONS_CHANGED` with a project dir whenever that dir's session list would read differently, never per streamed token. */
  readonly changes = new EventEmitter().setMaxListeners(0);

  private readonly db: ArcremoteDb;
  private readonly machineId: string;
  private readonly claudeBin: string | undefined;
  private readonly clientApp: string;
  private readonly logLine: (line: string) => void;
  private readonly idleMs: number;
  private readonly coldGraceMs: number;
  private readonly query: QueryFn;
  private readonly readMessages: typeof getSessionMessages;
  private readonly readInfo: typeof getSessionInfo;
  private readonly readHistory: HistoryReaders;

  private readonly lives = new Map<string, LiveSession>();
  // One start per session id: every caller that arrives while it runs gets the same promise.
  private readonly starting = new Map<string, Promise<LiveSession>>();
  // The `last_write_ms` stamp after a process exits; a restart waits for it so it compares against the fresh value.
  private readonly exiting = new Map<string, Promise<void>>();
  // Logs of sessions that are not live, kept while someone is subscribed.
  private readonly cold = new Map<string, SessionLog>();
  private readonly loading = new Map<string, Promise<SessionLog>>();
  // By session id, then boundary uuid, least recently used first: the stretch's messages that carry a picture, by uuid.
  private readonly stretchImages = new Map<
    string,
    { stretches: Map<string, Map<string, SessionMessage>>; timer: ReturnType<typeof setTimeout> }
  >();
  private probingModels: Promise<ModelInfo[]> | undefined;
  // By project dir: the last list a probe or a live session there reported, and the probe in flight.
  private readonly cachedCommands = new Map<string, { commands: SlashCommand[]; at: number }>();
  private readonly probingCommands = new Map<string, Promise<SlashCommand[]>>();
  private probingUsage: Promise<ClaudeUsageResponse> | undefined;
  private cachedUsage: ClaudeUsageResponse | undefined;
  private rateLimitAt = 0;

  constructor(options: SessionManagerOptions) {
    this.db = options.db;
    this.machineId = options.machineId;
    this.claudeBin = options.claudeBin;
    this.clientApp = options.clientApp;
    this.logLine = options.log ?? (() => {});
    this.idleMs = options.idleMs ?? IDLE_CLOSE_MS;
    this.coldGraceMs = options.coldGraceMs ?? COLD_GRACE_MS;
    this.query = options.sdk?.query ?? query;
    this.readMessages = options.sdk?.getSessionMessages ?? getSessionMessages;
    this.readInfo = options.sdk?.getSessionInfo ?? getSessionInfo;
    this.readHistory = {
      getSessionMessages: this.readMessages,
      listSubagents: options.sdk?.listSubagents ?? sdkHistoryReaders.listSubagents,
      getSubagentMessages: options.sdk?.getSubagentMessages ?? sdkHistoryReaders.getSubagentMessages,
      importSessionToStore: options.sdk?.importSessionToStore ?? sdkHistoryReaders.importSessionToStore,
    };
  }

  /** The models a new session can pick; before any process has reported them, one is started just to ask. */
  async models(): Promise<ModelInfo[]> {
    const known = getKnownModels(this.db);
    if (known.length > 0) return known;
    this.probingModels ??= this.probeModels().finally(() => {
      this.probingModels = undefined;
    });
    return this.probingModels;
  }

  private async probeModels(): Promise<ModelInfo[]> {
    const models = await this.probe(homedir(), 'models', 'claude models:', (q) => q.supportedModels());
    if (models.length > 0) putKnownModels(this.db, models);
    return models;
  }

  /** The `/` commands a session in `dir` offers, without the terminal-only ones; before a session there reports them, one is started just to ask. */
  async commands(dir: string): Promise<SlashCommand[]> {
    const cached = this.cachedCommands.get(dir);
    let commands: SlashCommand[];
    if (cached && Date.now() - cached.at < COMMANDS_TTL_MS) {
      commands = cached.commands;
    } else {
      let probing = this.probingCommands.get(dir);
      if (probing === undefined) {
        probing = this.probe(
          dir,
          'commands',
          'claude commands:',
          async (q) => (await q.initializationResult()).commands,
        )
          .then((probed) => {
            this.noteCommands(dir, probed);
            return probed;
          })
          .finally(() => this.probingCommands.delete(dir));
        this.probingCommands.set(dir, probing);
      }
      commands = await probing;
    }
    const terminal = new Set(getKnownTerminalCommands(this.db));
    return commands.filter((command) => !terminal.has(command.name));
  }

  private noteCommands(dir: string, commands: SlashCommand[]): void {
    this.cachedCommands.set(dir, { commands, at: Date.now() });
  }

  /** The plan's rate-limit windows, read at most once per `USAGE_TTL_MS`; a failed read is cached as unavailable too. */
  async usage(): Promise<ClaudeUsageResponse> {
    const cached = this.cachedUsage;
    if (cached && Date.now() - cached.checkedAt < USAGE_TTL_MS) return cached;
    this.probingUsage ??= this.probe(homedir(), 'usage', 'claude usage:', (q) =>
      q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(),
    )
      .then(
        (usage) => {
          const checkedAt = Date.now();
          this.recordUsage(usage, checkedAt);
          return claudeUsageResponse(usage, checkedAt);
        },
        (error: unknown): ClaudeUsageResponse => ({
          available: false,
          plan: null,
          windows: [],
          checkedAt: Date.now(),
          error: error instanceof Error ? error.message : String(error),
        }),
      )
      .then((result) => {
        this.cachedUsage = result;
        return result;
      })
      .finally(() => {
        this.probingUsage = undefined;
      });
    return this.probingUsage;
  }

  /** Reads usage on the machine's own timer so the history fills without a viewer; a machine without plan limits is not probed again. */
  async sampleUsage(now: number = Date.now()): Promise<void> {
    const cached = this.cachedUsage;
    if (cached && !cached.available && cached.error === null) return;
    if (cached?.available && now - this.rateLimitAt < USAGE_TTL_MS && now - cached.checkedAt < USAGE_STALE_MS) return;
    await this.usage();
  }

  /** Folds a window a live session reported into the cached read, so the ring and the history move between probes. */
  noteRateLimit(info: SDKRateLimitInfo, at: number = Date.now()): void {
    const cached = this.cachedUsage;
    const type = info.rateLimitType;
    if (!cached?.available || type === undefined || !(type in CLAUDE_USAGE_WINDOW_LABELS)) return;
    if (info.utilization === undefined) return;
    this.rateLimitAt = at;
    const label = CLAUDE_USAGE_WINDOW_LABELS[type as keyof typeof CLAUDE_USAGE_WINDOW_LABELS];
    // The event reports utilization as a fraction and the reset in seconds; the usage read uses percent and ms.
    const window = {
      label,
      usedPercent: info.utilization * 100,
      resetsAt: info.resetsAt === undefined ? null : info.resetsAt * 1000,
    };
    const known = cached.windows.some((w) => w.label === label);
    const windows = known ? cached.windows.map((w) => (w.label === label ? window : w)) : [...cached.windows, window];
    this.cachedUsage = { ...cached, windows };
    if (type !== 'five_hour' && type !== 'seven_day') return;
    const fiveHour = windows.find((w) => w.label === CLAUDE_USAGE_WINDOW_LABELS.five_hour);
    const weekly = windows.find((w) => w.label === CLAUDE_USAGE_WINDOW_LABELS.seven_day);
    this.recordSample({
      checkedAt: at,
      fiveHourPercent: fiveHour?.usedPercent ?? null,
      fiveHourResetsAt: fiveHour?.resetsAt ?? null,
      weeklyPercent: weekly?.usedPercent ?? null,
      weeklyResetsAt: weekly?.resetsAt ?? null,
    });
  }

  /** How many live sessions are in the middle of a turn. */
  runningTurns(): number {
    return [...this.lives.values()].filter((live) => !live.closing && live.state !== 'idle').length;
  }

  private recordUsage(usage: ClaudeUsage, checkedAt: number): void {
    const sample = claudeUsageSample(usage, checkedAt);
    if (sample !== null) this.recordSample(sample);
  }

  private recordSample(sample: ClaudeUsageSample): void {
    try {
      recordClaudeUsageSample(this.db, sample);
    } catch (error) {
      this.logLine(
        `arcremote-usage-history: could not record a sample: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Starts Claude Code without sending a message, runs one control request on it, and closes it. */
  private async probe<T>(
    cwd: string,
    what: 'models' | 'usage' | 'commands',
    logKey: 'claude models:' | 'claude usage:' | 'claude commands:',
    read: (q: Query) => Promise<T>,
  ): Promise<T> {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The input stays open until the answer arrives, since an ended input lets the CLI exit first; no message is sent, so no transcript is written.
    const probe = this.query({
      prompt: {
        [Symbol.asyncIterator]: () => ({
          next: () => held.then((): IteratorResult<SDKUserMessage> => ({ done: true, value: undefined })),
        }),
      },
      options: {
        cwd,
        persistSession: false,
        ...(this.claudeBin ? { pathToClaudeCodeExecutable: this.claudeBin } : {}),
        env: claudeChildEnv(claudeOwner(this.machineId, 'probe'), { CLAUDE_AGENT_SDK_CLIENT_APP: this.clientApp }),
        stderr: (data) => this.logLine(`${logKey} ${data.trimEnd()}`),
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A CLI that stays alive without answering would otherwise hold every later request on this promise.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`arcremote-probe: Claude Code did not report its ${what} in time`)),
        PROBE_TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([read(probe), timeout]);
    } finally {
      clearTimeout(timer);
      release();
      probe.close();
    }
  }

  /** One run with only tools that read and no transcript, so it never shows up as a session. */
  readonly generateDeployScript: GenerateScript = async ({ projectPath, cwd, prompt, abort }) => {
    const run = this.query({
      prompt,
      options: {
        cwd: projectPath,
        additionalDirectories: [cwd],
        abortController: abort,
        persistSession: false,
        // `tools` leaves MCP servers in, and `dontAsk` refuses what would otherwise wait on a prompt nobody sees.
        tools: ['Read', 'Glob', 'Grep'],
        strictMcpConfig: true,
        permissionMode: 'dontAsk',
        outputFormat: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: { script: { type: 'string', description: 'The whole bash script, with no Markdown fence.' } },
            required: ['script'],
            additionalProperties: false,
          },
        },
        ...(this.claudeBin ? { pathToClaudeCodeExecutable: this.claudeBin } : {}),
        env: claudeChildEnv(claudeOwner(this.machineId, 'probe'), { CLAUDE_AGENT_SDK_CLIENT_APP: this.clientApp }),
        stderr: (data) => this.logLine(`claude deploy script: ${data.trimEnd()}`),
      },
    });
    for await (const message of run) {
      if (message.type !== 'result') continue;
      // A `success` can still carry `is_error`, with the API's error as its text.
      if (message.subtype !== 'success')
        throw new Error(message.errors.join('\n') || 'Claude could not write a script.');
      if (message.is_error) throw new Error(message.result || 'Claude could not write a script.');
      const script = (message.structured_output as { script?: unknown } | undefined)?.script;
      if (typeof script === 'string' && script.trim() !== '') return script;
      break;
    }
    throw new Error('Claude ended without writing a script.');
  };

  /** The log to stream to a viewer: the live session's, or one built from the stored transcript. */
  async open(dir: string, sessionId: string): Promise<SessionLog> {
    const live = this.lives.get(sessionId);
    if (live) return live.log;
    const starting = this.starting.get(sessionId);
    if (starting) {
      const started = await starting.catch(() => null);
      if (started) return started.log;
    }
    const cached = this.cold.get(sessionId);
    if (cached) return cached;
    let loading = this.loading.get(sessionId);
    if (loading === undefined) {
      loading = this.buildCold(dir, sessionId).finally(() => this.loading.delete(sessionId));
      this.loading.set(sessionId, loading);
    }
    return loading;
  }

  /** The stored stretch that ends at the compaction `boundaryUuid`; a log built from disk starts at the last compaction. */
  async historyBefore(dir: string, sessionId: string, boundaryUuid: string): Promise<SessionMessage[]> {
    const messages = await loadHistoryBefore(this.db, sessionId, dir, boundaryUuid, this.readHistory);
    if (messages === null) {
      throw new SessionError('compaction_not_found', 404, 'This session has no compaction with that id.');
    }
    const stretches = this.stretchImages.get(sessionId)?.stretches ?? new Map<string, Map<string, SessionMessage>>();
    stretches.delete(boundaryUuid);
    stretches.set(boundaryUuid, new Map(messages.filter((m) => imageAt(m, 0) !== null).map((m) => [m.uuid, m])));
    for (const oldest of stretches.keys()) {
      if (stretches.size <= STRETCH_IMAGES_MAX) break;
      stretches.delete(oldest);
    }
    this.retainStretchImages(sessionId, stretches);
    return messages;
  }

  /** The image a `ref` source names: from the log a viewer is reading, an earlier stretch read lately, else the stored transcript. */
  async image(dir: string, sessionId: string, uuid: string, index: number): Promise<StoredImage> {
    const log = this.lives.get(sessionId)?.log ?? this.cold.get(sessionId);
    const logged = log?.message(uuid);
    const image =
      (logged === undefined ? null : imageAt(logged, index)) ??
      this.stretchImage(sessionId, uuid, index) ??
      imageAt(await readStoredEntry(sessionId, dir, uuid, this.readHistory), index);
    if (image === null) throw new SessionError('image_not_found', 404, 'This image is no longer in the session.');
    return image;
  }

  /** The running process of a web session, starting it when there is none. */
  ensureLive(dir: string, sessionId: string, opts: EnsureLiveOptions = {}): Promise<LiveSession> {
    const live = this.lives.get(sessionId);
    // A session that is closing takes no more work; `start` waits for its exit and replaces it.
    if (live && !live.closing) return Promise.resolve(live);
    const inFlight = this.starting.get(sessionId);
    if (inFlight) {
      if (!opts.force) return inFlight;
      // The start this caller joined was not forced, so its refusal is not this caller's answer.
      return inFlight.catch((err) => {
        if (err instanceof SessionError && err.code === 'session_changed_outside') {
          return this.ensureLive(dir, sessionId, opts);
        }
        throw err;
      });
    }
    const starting = this.start(dir, sessionId, opts).finally(() => this.starting.delete(sessionId));
    this.starting.set(sessionId, starting);
    return starting;
  }

  notifySessionsChanged(dir: string): void {
    this.changes.emit(SESSIONS_CHANGED, dir);
  }

  live(sessionId: string): LiveSession | null {
    return this.lives.get(sessionId) ?? null;
  }

  liveIn(dir: string): LiveSession[] {
    return [...this.lives.values()].filter((session) => session.dir === dir);
  }

  /** The most urgent run state among the dir's live sessions: a request waiting on the user outranks a running turn. */
  activityIn(dir: string): Project['activity'] {
    let activity: Project['activity'];
    for (const session of this.liveIn(dir)) {
      if (session.state === 'requires_action') return 'requires_action';
      if (session.state === 'running') activity = 'running';
    }
    return activity;
  }

  stateOf(sessionId: string): SessionRunState | null {
    return this.lives.get(sessionId)?.state ?? null;
  }

  /** When the conversation last moved: a turn sent or finished here, or the transcript's `lastModified` when something else wrote it since. */
  lastActivityOf(sessionId: string, lastModified: number): number {
    const row = getWebSession(this.db, sessionId);
    if (row === null || row.lastTurnAt === null) return lastModified;
    // Claude Code writes to the transcript when its process closes too, which is no activity.
    const writtenHere =
      this.lives.has(sessionId) ||
      this.exiting.has(sessionId) ||
      (row.lastWriteMs !== null && lastModified <= row.lastWriteMs);
    return writtenHere ? row.lastTurnAt : lastModified;
  }

  /** True when the session is live or Claude Code's store has a transcript for it. */
  async exists(dir: string, sessionId: string): Promise<boolean> {
    if (this.lives.has(sessionId)) return true;
    // `getSessionInfo` answers undefined for a transcript without a summary, so the messages decide for that one.
    if ((await this.readInfo(sessionId, { dir })) !== undefined) return true;
    return this.hasTranscript(dir, sessionId);
  }

  /** Closes each live session that has been unwatched and at rest for the idle period. Meant to run on a timer. */
  closeIdle(now: number = Date.now()): void {
    for (const live of this.lives.values()) {
      if (live.closing) continue;
      const atRest =
        live.log.subscriberCount === 0 && live.state === 'idle' && !live.hasPendingRequest && !live.hasLiveTasks;
      // Measured from the last activity, not from the first tick that saw it at rest: use between two ticks counts.
      const restingSince = Math.max(live.lastActivityAt, live.log.lastSubscriptionAt);
      if (atRest && now - restingSince >= this.idleMs) void live.close();
    }
  }

  /** Stops every process and waits for each `last_write_ms` stamp. */
  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.starting.values()]);
    await Promise.allSettled([...this.lives.values()].map((live) => live.close()));
    await Promise.allSettled([...this.exiting.values()]);
  }

  private async start(dir: string, sessionId: string, opts: EnsureLiveOptions): Promise<LiveSession> {
    // `onExit` was registered on `closed` first, so the session has left `lives` and its stamp is in `exiting` by then.
    await this.lives.get(sessionId)?.closed;
    await this.exiting.get(sessionId);
    let permissionMode: PermissionMode;
    let model: string | null;
    let effort: EffortLevel | null;
    let history: SessionMessage[] = [];
    let begin: 'create' | 'resume' = 'resume';
    // True when the transcript moved on outside this app, which leaves a cached log without those turns.
    let stale = false;
    if (opts.create) {
      begin = 'create';
      permissionMode = opts.create.permissionMode;
      model = opts.create.model ?? null;
      effort = opts.create.effort ?? null;
      insertWebSession(this.db, { sessionId, permissionMode, model, effort });
    } else {
      const row = getWebSession(this.db, sessionId);
      const info = await this.readInfo(sessionId, { dir });
      if (row === null) {
        if (info === undefined && !(await this.hasTranscript(dir, sessionId))) throw notFound();
        throw new SessionError(
          'session_is_local',
          409,
          'This session was started in a terminal. Continue it on the web to send messages from here.',
        );
      }
      stale = row.lastWriteMs !== null && info !== undefined && info.lastModified > row.lastWriteMs;
      if (stale && !opts.force) {
        throw new SessionError(
          'session_changed_outside',
          409,
          'This session was continued outside this app since it was last used here.',
        );
      }
      permissionMode = row.permissionMode;
      model = row.model;
      effort = row.effort;
      // A session whose first process died before writing anything has no transcript to resume.
      if (info === undefined && !(await this.hasTranscript(dir, sessionId))) begin = 'create';
      else if (stale || !this.cold.has(sessionId)) {
        history = await loadHistory(this.db, sessionId, dir, this.readHistory);
      }
    }

    // No await from here on: the log a viewer already reads is taken over, so its subscribers see the new turn.
    if (stale) {
      // Its subscribers are cut loose; they reconnect to the new log and its different epoch resets them.
      this.cold.get(sessionId)?.close();
      this.cold.delete(sessionId);
    }
    const adopted = this.cold.get(sessionId);
    const log = adopted ?? new SessionLog();
    if (adopted) {
      this.cold.delete(sessionId);
      adopted.onEmpty = undefined;
    } else {
      this.fillFromHistory(log, sessionId, history);
    }
    let live: LiveSession;
    try {
      live = new LiveSession({
        db: this.db,
        sessionId,
        dir,
        log,
        start: begin,
        permissionMode,
        model,
        effort,
        claudeBin: this.claudeBin,
        clientApp: this.clientApp,
        query: this.query,
        machineId: this.machineId,
        onRateLimit: (info) => this.noteRateLimit(info),
        onCommands: (commands) => this.noteCommands(dir, commands),
        onChange: () => this.notifySessionsChanged(dir),
        logLine: this.logLine,
      });
    } catch (err) {
      if (adopted) this.keepCold(sessionId, adopted);
      throw err;
    }
    this.lives.set(sessionId, live);
    this.notifySessionsChanged(dir);
    void live.closed.then(() => this.onExit(live));
    return live;
  }

  private onExit(live: LiveSession): void {
    const { sessionId, dir, log } = live;
    if (this.lives.get(sessionId) === live) this.lives.delete(sessionId);
    this.notifySessionsChanged(dir);
    // Kept even unwatched for the grace period: a process that dies at startup must still show its error to the first viewer.
    if (!this.cold.has(sessionId)) this.keepCold(sessionId, log);
    const stamp = (async () => {
      const info = await this.readInfo(sessionId, { dir });
      if (info !== undefined) setWebSessionLastWrite(this.db, sessionId, info.lastModified);
    })()
      .catch((err) => {
        const reason = err instanceof Error ? err.message : String(err);
        this.logLine(`arcremote-session: could not record the last write of ${sessionId}: ${reason}`);
      })
      .finally(() => {
        if (this.exiting.get(sessionId) === stamp) this.exiting.delete(sessionId);
      });
    this.exiting.set(sessionId, stamp);
  }

  private async buildCold(dir: string, sessionId: string): Promise<SessionLog> {
    const history = await loadHistory(this.db, sessionId, dir, this.readHistory);
    // `getSessionInfo` also answers undefined for a transcript without a summary, so it only decides for an empty one.
    if (history.length === 0 && !this.lives.has(sessionId) && (await this.readInfo(sessionId, { dir })) === undefined) {
      throw notFound();
    }
    // The session may have started, or a start may have cached a log, while the transcript was being read.
    const live = this.lives.get(sessionId);
    if (live) return live.log;
    const cached = this.cold.get(sessionId);
    if (cached) return cached;
    const log = new SessionLog();
    this.fillFromHistory(log, sessionId, history);
    this.keepCold(sessionId, log);
    return log;
  }

  /** The stored transcript, then an error for a turn a stop cut off, since the transcript itself never records the cut. */
  private fillFromHistory(log: SessionLog, sessionId: string, history: SessionMessage[]): void {
    for (const message of history) log.append({ type: 'history', message });
    if (getWebSession(this.db, sessionId)?.turnOpen) {
      const message = { ...turnCutOffResult(), uuid: `cut-off-${sessionId}`, session_id: sessionId };
      log.append({ type: 'sdk', message: message as unknown as SDKMessage });
    }
  }

  private keepCold(sessionId: string, log: SessionLog): void {
    this.cold.set(sessionId, log);
    // Dropped after a grace period, not at once: a caller of `open()` subscribes a moment later, and a reload reconnects.
    const dropLater = () => {
      const timer = setTimeout(() => {
        if (this.cold.get(sessionId) === log && log.subscriberCount === 0) this.cold.delete(sessionId);
      }, this.coldGraceMs);
      timer.unref?.();
    };
    log.onEmpty = dropLater;
    if (log.subscriberCount === 0) dropLater();
  }

  private stretchImage(sessionId: string, uuid: string, index: number): StoredImage | null {
    const kept = this.stretchImages.get(sessionId);
    if (kept === undefined) return null;
    for (const [boundaryUuid, images] of kept.stretches) {
      const message = images.get(uuid);
      if (message === undefined) continue;
      kept.stretches.delete(boundaryUuid);
      kept.stretches.set(boundaryUuid, images);
      this.retainStretchImages(sessionId, kept.stretches);
      return imageAt(message, index);
    }
    return null;
  }

  private retainStretchImages(sessionId: string, stretches: Map<string, Map<string, SessionMessage>>): void {
    clearTimeout(this.stretchImages.get(sessionId)?.timer);
    const timer = setTimeout(() => this.stretchImages.delete(sessionId), STRETCH_IMAGES_TTL_MS);
    timer.unref?.();
    this.stretchImages.set(sessionId, { stretches, timer });
  }

  private async hasTranscript(dir: string, sessionId: string): Promise<boolean> {
    const messages = await this.readMessages(sessionId, { dir, limit: 1, includeSystemMessages: true });
    return messages.length > 0;
  }
}

function notFound(): SessionError {
  return new SessionError('session_not_found', 404, 'This session does not exist in this folder.');
}
