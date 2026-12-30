import { z } from 'zod';
import { UpdateArcremoteError, UpdateArcremoteResponse } from './release';

const seg = encodeURIComponent;

/** `ROUTES.machine` paths are the ones the machine's Hono app sees; the browser reaches them through `ROUTES.machineProxy(machineId, path)`. */
export const ROUTES = {
  health: '/api/health',
  keys: '/api/keys',
  key: (id: string) => `/api/keys/${seg(id)}`,
  machines: '/api/machines',
  machineById: (id: string) => `/api/machines/${seg(id)}`,
  machineProxy: (id: string, path: string) => `/api/machines/${seg(id)}${path}`,
  events: '/api/events',
  installScript: '/install.sh',
  manifest: '/arcremote/manifest.json',
  download: (file: string) => `/arcremote/download/${seg(file)}`,
  machine: {
    status: '/status',
    dirs: '/dirs',
    dirSearch: '/dirs/search',
    models: '/models',
    usage: '/usage',
    usageHistory: '/usage/history',
    update: '/update',
    machineEvents: '/events',
    projects: '/projects',
    project: (pid: string) => `/projects/${seg(pid)}`,
    mentions: (pid: string) => `/projects/${seg(pid)}/mentions`,
    commands: (pid: string) => `/projects/${seg(pid)}/commands`,
    gitStatus: (pid: string) => `/projects/${seg(pid)}/git/status`,
    gitDiff: (pid: string) => `/projects/${seg(pid)}/git/diff`,
    gitLog: (pid: string) => `/projects/${seg(pid)}/git/log`,
    gitBranches: (pid: string) => `/projects/${seg(pid)}/git/branches`,
    gitCommit: (pid: string) => `/projects/${seg(pid)}/git/commit`,
    gitCommitDetail: (pid: string) => `/projects/${seg(pid)}/git/commit-detail`,
    gitHeadMessage: (pid: string) => `/projects/${seg(pid)}/git/head-message`,
    gitStage: (pid: string) => `/projects/${seg(pid)}/git/stage`,
    gitUnstage: (pid: string) => `/projects/${seg(pid)}/git/unstage`,
    gitCheckout: (pid: string) => `/projects/${seg(pid)}/git/checkout`,
    gitFetch: (pid: string) => `/projects/${seg(pid)}/git/fetch`,
    gitPull: (pid: string) => `/projects/${seg(pid)}/git/pull`,
    gitPush: (pid: string) => `/projects/${seg(pid)}/git/push`,
    gitInit: (pid: string) => `/projects/${seg(pid)}/git/init`,
    deploy: (pid: string) => `/projects/${seg(pid)}/deploy`,
    deployRun: (pid: string) => `/projects/${seg(pid)}/deploy/run`,
    deployStop: (pid: string) => `/projects/${seg(pid)}/deploy/stop`,
    deployGenerate: (pid: string) => `/projects/${seg(pid)}/deploy/generate`,
    files: (pid: string) => `/projects/${seg(pid)}/files`,
    fileText: (pid: string) => `/projects/${seg(pid)}/files/text`,
    fileRaw: (pid: string) => `/projects/${seg(pid)}/files/raw`,
    filePage: (pid: string, path: string) => `/projects/${seg(pid)}/files/page/${path.split('/').map(seg).join('/')}`,
    fileDownload: (pid: string) => `/projects/${seg(pid)}/files/download`,
    fileCreate: (pid: string) => `/projects/${seg(pid)}/files/create`,
    fileMove: (pid: string) => `/projects/${seg(pid)}/files/move`,
    fileUpload: (pid: string) => `/projects/${seg(pid)}/files/upload`,
    sessions: (pid: string) => `/projects/${seg(pid)}/sessions`,
    session: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}`,
    fork: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/fork`,
    messages: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/messages`,
    permissionMode: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/permission-mode`,
    model: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/model`,
    effort: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/effort`,
    interrupt: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/interrupt`,
    stopTask: (pid: string, sid: string, taskId: string) =>
      `/projects/${seg(pid)}/sessions/${seg(sid)}/tasks/${seg(taskId)}/stop`,
    context: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/context`,
    request: (pid: string, sid: string, requestId: string) =>
      `/projects/${seg(pid)}/sessions/${seg(sid)}/requests/${seg(requestId)}`,
    events: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/events`,
    historyBefore: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/history`,
    earlierEvents: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/events/earlier`,
    sessionImage: (pid: string, sid: string, message: string, index: number) =>
      `/projects/${seg(pid)}/sessions/${seg(sid)}/images/${seg(message)}/${index}`,
  },
} as const;

/** Named SSE event on `ROUTES.events`: the machine list changed and must be refetched. */
export const MACHINES_CHANGED = 'machines_changed';
/** Named SSE event on `ROUTES.machine.machineEvents`: a project's session list changed and must be refetched. */
export const SESSIONS_CHANGED = 'sessions_changed';
export const SessionsChangedData = z.object({ projectId: z.string() });
/** Named SSE event every event stream sends while idle; a client that has seen one reads a long silence as a dead connection. */
export const STREAM_PING = 'stream_ping';
/** Sent as `retry:` on every event stream: how long the browser waits before reconnecting a dropped stream by itself. */
export const STREAM_RETRY_MS = 1000;
/** Query parameter standing in for the `Last-Event-ID` header on a session stream the client reopens itself; the header wins when both are sent. */
export const LAST_EVENT_ID_PARAM = 'lastEventId';
/** Query parameter set to `1` by a client that loads images by `ref` source instead of getting them inline; an older arcremote ignores it. */
export const IMAGE_REFS_PARAM = 'imageRefs';
/** Query parameter set to `1` on a session stream by a client that reads the events before `reset.earlierBefore` itself; an older arcremote ignores it. */
export const TAIL_PARAM = 'tail';
export type SessionsChangedData = z.infer<typeof SessionsChangedData>;

/** Every error body, from the server and from a machine. */
export const ApiErrorBody = z.object({ code: z.string(), message: z.string() });
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

export const PermissionModeSchema = z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const EffortLevelSchema = z.enum(EFFORT_LEVELS);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const SessionStateSchema = z.enum(['idle', 'running', 'requires_action']);
export type SessionRunState = z.infer<typeof SessionStateSchema>;

export const HealthResponse = z.object({ status: z.literal('ok') });
export type HealthResponse = z.infer<typeof HealthResponse>;

export const ApiKeyInfo = z.object({
  id: z.string(),
  name: z.string(),
  /** Null on a key created before keys were stored. */
  key: z.string().nullable(),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
});
export type ApiKeyInfo = z.infer<typeof ApiKeyInfo>;
export const ListKeysResponse = z.array(ApiKeyInfo);

export const CreateKeyRequest = z.object({ name: z.string().trim().min(1).max(60) });
export type CreateKeyRequest = z.infer<typeof CreateKeyRequest>;
export const CreateKeyResponse = z.object({ id: z.string(), name: z.string(), key: z.string() });
export type CreateKeyResponse = z.infer<typeof CreateKeyResponse>;

export const MachineInfo = z.object({
  id: z.string(),
  name: z.string().nullable(),
  online: z.boolean(),
  connectedAt: z.number().nullable(),
  lastSeenAt: z.number().nullable(),
  version: z.string().nullable(),
  target: z.string().nullable(),
  // The release version this machine can update to; null when none is newer or servable for its target.
  updateVersion: z.string().nullable(),
});
export type MachineInfo = z.infer<typeof MachineInfo>;
export const ListMachinesResponse = z.array(MachineInfo);

export const RenameMachineRequest = z.object({ name: z.string().trim().min(1).max(60) });
export type RenameMachineRequest = z.infer<typeof RenameMachineRequest>;

export const OkResponse = z.object({ ok: z.literal(true) });
export type OkResponse = z.infer<typeof OkResponse>;

export const MachineStatus = z.object({
  version: z.string(),
  target: z.string(),
  claudeCodeVersion: z.string().nullable(),
  ripgrep: z.boolean(),
  selfUpdate: z.enum(['available', 'not_supervised']),
});
export type MachineStatus = z.infer<typeof MachineStatus>;

/** The slice of the SDK's `ModelInfo` the model picker reads; the route returns the whole entries. */
export const ModelsResponse = z.array(
  z.looseObject({
    value: z.string(),
    displayName: z.string(),
    description: z.string(),
    resolvedModel: z.string().optional(),
    supportedEffortLevels: z.array(z.string()).optional(),
  }),
);
export type ModelsResponse = z.infer<typeof ModelsResponse>;

/** The slice of the SDK's `SlashCommand` the `/` menu reads; the route returns the whole entries, terminal-only ones left out. */
export const CommandsResponse = z.array(
  z.looseObject({
    name: z.string(),
    description: z.string(),
    argumentHint: z.string(),
  }),
);
export type CommandsResponse = z.infer<typeof CommandsResponse>;

/** The Claude plan's rate-limit windows; `available` is false for API keys, 3P providers, or a failed read (`error`). */
/** The label of each plan window, by the key Claude Code reports it under. */
export const CLAUDE_USAGE_WINDOW_LABELS = {
  five_hour: '5 hours',
  seven_day: 'Weekly',
  seven_day_opus: 'Weekly (Opus)',
  seven_day_sonnet: 'Weekly (Sonnet)',
  seven_day_oauth_apps: 'Weekly (OAuth apps)',
} as const;

export const ClaudeUsageResponse = z.object({
  available: z.boolean(),
  plan: z.string().nullable(),
  windows: z.array(z.object({ label: z.string(), usedPercent: z.number(), resetsAt: z.number().nullable() })),
  checkedAt: z.number(),
  error: z.string().nullable(),
});
export type ClaudeUsageResponse = z.infer<typeof ClaudeUsageResponse>;

/** Plan usage reads, oldest first, kept only when a percent moved; about five weeks of them. */
export const ClaudeUsageHistoryResponse = z.object({
  samples: z.array(
    z.object({
      checkedAt: z.number(),
      fiveHourPercent: z.number().nullable(),
      fiveHourResetsAt: z.number().nullable(),
      weeklyPercent: z.number().nullable(),
      weeklyResetsAt: z.number().nullable(),
    }),
  ),
});
export type ClaudeUsageHistoryResponse = z.infer<typeof ClaudeUsageHistoryResponse>;

/** The SDK's entry for whatever Claude Code runs when no model is passed. */
export const DEFAULT_MODEL_VALUE = 'default';

function parseModelId(id: string): { family: string; version: number[] } {
  if (!id.startsWith('claude-')) return { family: id, version: [] };
  // A trailing tag such as `[1m]` names a variant: it stays in the family and out of the version.
  const tag = id.match(/\[[^\]]*\]$/)?.[0] ?? '';
  const parts = id.slice(0, id.length - tag.length).split('-');
  const numeric = (part: string) => /^\d+$/.test(part);
  return {
    family: parts.filter((part) => !numeric(part)).join('-') + tag,
    // An eight-digit segment is a release date, not a version.
    version: parts.filter((part) => numeric(part) && part.length < 8).map(Number),
  };
}

function modelFamily(entry: { value: string; resolvedModel?: string }): string {
  return parseModelId(entry.resolvedModel ?? entry.value).family;
}

function compareModelVersion(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The newest entry of each Claude family (`claude-opus-4-8` and `claude-opus-5-5` are one family, `claude-opus-5-5[1m]` another); `default` stays only while no other entry covers its family, and other ids pass through. */
export function latestModels<T extends { value: string; resolvedModel?: string }>(models: T[]): T[] {
  const best = new Map<string, { entry: T; version: number[] }>();
  const defaults: T[] = [];
  for (const entry of models) {
    if (entry.value === DEFAULT_MODEL_VALUE) {
      defaults.push(entry);
      continue;
    }
    const { family, version } = parseModelId(entry.resolvedModel ?? entry.value);
    const held = best.get(family);
    if (!held || compareModelVersion(version, held.version) > 0) best.set(family, { entry, version });
  }
  const shownDefaults = defaults.filter((entry) => !best.has(modelFamily(entry)));
  return [...shownDefaults, ...[...best.values()].map((held) => held.entry)];
}

/** The `latestModels` entry for a session that has no model of its own: the newest of the family Claude Code's default belongs to. */
export function defaultModel<T extends { value: string; resolvedModel?: string }>(models: T[]): T | undefined {
  const fallback = models.find((entry) => entry.value === DEFAULT_MODEL_VALUE);
  if (!fallback) return undefined;
  return latestModels(models).find((entry) => modelFamily(entry) === modelFamily(fallback));
}

export const DirsResponse = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(z.object({ name: z.string() })),
});
export type DirsResponse = z.infer<typeof DirsResponse>;

export const Project = z.object({
  id: z.string(),
  path: z.string(),
  name: z.string(),
  lastOpenedAt: z.number(),
  // Absent from an older arcremote and while no session in the folder is mid-turn.
  activity: SessionStateSchema.exclude(['idle']).optional(),
});
export type Project = z.infer<typeof Project>;
export const ListProjectsResponse = z.array(Project);
export const OpenProjectRequest = z.object({ path: z.string().min(1) });
export type OpenProjectRequest = z.infer<typeof OpenProjectRequest>;

/** `force` updates even while sessions are in the middle of a turn. */
export const UpdateMachineRequest = z.object({ force: z.boolean().optional() });
export type UpdateMachineRequest = z.infer<typeof UpdateMachineRequest>;

export const UpdateResponse = z.union([UpdateArcremoteResponse, UpdateArcremoteError]);
export type UpdateResponse = z.infer<typeof UpdateResponse>;

export const SessionSummary = z.object({
  sessionId: z.string(),
  kind: z.enum(['web', 'local']),
  summary: z.string(),
  customTitle: z.string().optional(),
  /** When the conversation last moved, not when its transcript file was last written. */
  lastModified: z.number(),
  createdAt: z.number().optional(),
  gitBranch: z.string().optional(),
  tag: z.string().optional(),
  archived: z.boolean().optional(),
  state: SessionStateSchema.nullable(),
  /** Web sessions only: the stored mode, model and effort the next start will use, since a session that is not live reports none of them on its stream. */
  permissionMode: PermissionModeSchema.optional(),
  model: z.string().nullable().optional(),
  effort: EffortLevelSchema.nullable().optional(),
});
export type SessionSummary = z.infer<typeof SessionSummary>;
export const ListSessionsResponse = z.array(SessionSummary);

export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];
export const MAX_IMAGES = 10;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** The non-file fields of `POST /sessions` (multipart; files travel in `images`). */
export const CreateSessionFields = z.object({
  text: z.string(),
  permissionMode: PermissionModeSchema.default('bypassPermissions'),
  model: z.string().min(1).optional(),
  effort: EffortLevelSchema.optional(),
});
export type CreateSessionFields = z.infer<typeof CreateSessionFields>;
export const SessionIdResponse = z.object({ sessionId: z.string() });
export type SessionIdResponse = z.infer<typeof SessionIdResponse>;

export const PatchSessionRequest = z.object({
  title: z.string().optional(),
  tag: z.string().nullable().optional(),
  archived: z.boolean().optional(),
});
export type PatchSessionRequest = z.infer<typeof PatchSessionRequest>;

/** The non-file fields of `POST /sessions/:sid/messages` (multipart; files travel in `images`). */
export const SendMessageFields = z.object({ text: z.string(), force: z.boolean().default(false) });
export type SendMessageFields = z.infer<typeof SendMessageFields>;
export const SendMessageResponse = z.object({ uuid: z.string() });
export type SendMessageResponse = z.infer<typeof SendMessageResponse>;

export const SetPermissionModeRequest = z.object({ mode: PermissionModeSchema });
export type SetPermissionModeRequest = z.infer<typeof SetPermissionModeRequest>;
export const SetPermissionModeResponse = z.object({ mode: PermissionModeSchema });
export type SetPermissionModeResponse = z.infer<typeof SetPermissionModeResponse>;

/** `effort` is the level to run the new model on, null for the model's default; absent keeps the session's level. */
export const SetModelRequest = z.object({ model: z.string().min(1), effort: EffortLevelSchema.nullable().optional() });
export type SetModelRequest = z.infer<typeof SetModelRequest>;
export const SetModelResponse = z.object({ model: z.string(), effort: EffortLevelSchema.nullable().optional() });
export type SetModelResponse = z.infer<typeof SetModelResponse>;

/** Null goes back to the model's default effort. */
export const SetEffortRequest = z.object({ effort: EffortLevelSchema.nullable() });
export type SetEffortRequest = z.infer<typeof SetEffortRequest>;
export const SetEffortResponse = z.object({ effort: EffortLevelSchema.nullable() });
export type SetEffortResponse = z.infer<typeof SetEffortResponse>;

/** The slice of `Query.getContextUsage()` the context meter reads; the route returns the SDK's whole result. */
export const ContextUsageResponse = z.looseObject({
  totalTokens: z.number(),
  /** The window the CLI enforces: the model's, or less when `CLAUDE_CODE_AUTO_COMPACT_WINDOW` caps it. */
  maxTokens: z.number(),
  autoCompactThreshold: z.number().optional(),
  isAutoCompactEnabled: z.boolean().optional(),
  categories: z.array(z.looseObject({ name: z.string(), tokens: z.number(), kind: z.string().optional() })),
});
export type ContextUsageResponse = z.infer<typeof ContextUsageResponse>;

export const ApprovalDecision = z.object({
  decision: z.enum(['allow', 'allow_always', 'deny']),
  message: z.string().optional(),
});
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;
/** Keyed by each question's `question` text; the value is the chosen labels joined by `, ` or the typed text. */
export const QuestionAnswers = z.object({
  answers: z.record(z.string(), z.string()),
  /** Keyed like `answers`: the user's note and the preview of the picked option, passed to the SDK as is. */
  annotations: z
    .record(z.string(), z.object({ notes: z.string().optional(), preview: z.string().optional() }))
    .optional(),
});
export type QuestionAnswers = z.infer<typeof QuestionAnswers>;
export const ResolveRequestBody = z.union([ApprovalDecision, QuestionAnswers]);
export type ResolveRequestBody = z.infer<typeof ResolveRequestBody>;

const FileMatchRangeSchema = z.object({ start: z.number(), end: z.number() });
const FileMentionMatchSchema = z.object({
  name: z.string(),
  path: z.string(),
  nameMatches: z.array(FileMatchRangeSchema),
  dirMatches: z.array(FileMatchRangeSchema),
});
export const MentionsResponse = z.object({
  matches: z.array(FileMentionMatchSchema),
  truncated: z.boolean(),
});
export type MentionsResponse = z.infer<typeof MentionsResponse>;

/** `matches[].path` is relative to `root`, the folder the search walked. */
export const DirSearchResponse = z.object({
  root: z.string(),
  matches: z.array(FileMentionMatchSchema),
  truncated: z.boolean(),
});
export type DirSearchResponse = z.infer<typeof DirSearchResponse>;

export const GitStatusResponse = z.object({
  branch: z.string(),
  upstream: z.string().nullable(),
  ahead: z.number(),
  behind: z.number(),
  /** `origin`'s URL, null when there is none; absent from arcremote before 1.2.0. */
  remoteUrl: z.string().nullable().optional(),
  /** The project folder's path from the repository root, `''` or ending in `/`; absent from arcremote before 1.8.3. */
  prefix: z.string().optional(),
  /** `path` is from the repository root; `index` and `worktree` are the porcelain v2 XY letters: `.` unchanged, `?` untracked. */
  files: z.array(z.object({ path: z.string(), index: z.string(), worktree: z.string() })),
});
export type GitStatusResponse = z.infer<typeof GitStatusResponse>;

export const GitDiffResponse = z.object({ patch: z.string(), truncated: z.boolean() });
export type GitDiffResponse = z.infer<typeof GitDiffResponse>;

export const GIT_LOG_DEFAULT_LIMIT = 30;
export const GIT_LOG_MAX_LIMIT = 200;
export const GitLogEntry = z.object({ hash: z.string(), subject: z.string(), author: z.string(), date: z.string() });
export type GitLogEntry = z.infer<typeof GitLogEntry>;
export const GitLogResponse = z.array(GitLogEntry);

/** `remote` marks a branch that exists only on a remote, named without the remote; absent from arcremote before 1.2.0. */
export const GitBranch = z.object({ name: z.string(), current: z.boolean(), remote: z.boolean().optional() });
export type GitBranch = z.infer<typeof GitBranch>;
export const GitBranchesResponse = z.array(GitBranch);

/** Without `paths` the commit takes the index as staged; `paths` may be empty only when amending, which then rewrites the message alone. */
export const GitCommitRequest = z
  .object({
    message: z.string().trim().min(1),
    paths: z.array(z.string().min(1)).optional(),
    amend: z.boolean().optional(),
  })
  .refine((body) => body.amend === true || body.paths === undefined || body.paths.length > 0);
export type GitCommitRequest = z.infer<typeof GitCommitRequest>;
export const GitCommitResponse = z.object({ hash: z.string() });
export type GitCommitResponse = z.infer<typeof GitCommitResponse>;

/** `patch` is the diff against the first parent; `files` lists what it touches in the patch's order, `status` being git's letter and a binary file counting no lines. */
export const GitCommitDetailResponse = z.object({
  hash: z.string(),
  parents: z.array(z.string()),
  author: z.string(),
  email: z.string(),
  date: z.string(),
  message: z.string(),
  files: z.array(
    z.object({
      status: z.string(),
      path: z.string(),
      origPath: z.string().optional(),
      additions: z.number(),
      deletions: z.number(),
      binary: z.boolean(),
    }),
  ),
  patch: z.string(),
  truncated: z.boolean(),
});
export type GitCommitDetailResponse = z.infer<typeof GitCommitDetailResponse>;

export const GitHeadMessageResponse = z.object({ message: z.string().nullable() });
export type GitHeadMessageResponse = z.infer<typeof GitHeadMessageResponse>;

export const GitPathsRequest = z.object({ paths: z.array(z.string().min(1)).min(1) });
export type GitPathsRequest = z.infer<typeof GitPathsRequest>;

export const GitCheckoutRequest = z.object({ branch: z.string().min(1) });
export type GitCheckoutRequest = z.infer<typeof GitCheckoutRequest>;

export const GitPullRequest = z.object({ rebase: z.boolean().optional() });
export type GitPullRequest = z.infer<typeof GitPullRequest>;

export const GitPushModeSchema = z.enum([
  'normal',
  'set-upstream',
  'force-with-lease',
  'force-with-lease-no-includes',
  'force',
]);
export type GitPushMode = z.infer<typeof GitPushModeSchema>;
export const GitPushRequest = z.object({ mode: GitPushModeSchema });
export type GitPushRequest = z.infer<typeof GitPushRequest>;

/** `output` is the first line git printed, possibly empty. */
export const GitRemoteResponse = z.object({ output: z.string() });
export type GitRemoteResponse = z.infer<typeof GitRemoteResponse>;

/** A blank field leaves that part alone; `branch` names the first branch of a new repository. */
export const GitInitRequest = z.object({
  branch: z.string().trim().min(1).optional(),
  remoteUrl: z.string().trim().min(1).optional(),
});
export type GitInitRequest = z.infer<typeof GitInitRequest>;
/** `initialized` is false when the folder already was in a repository, so only the remote was set. */
export const GitInitResponse = z.object({ initialized: z.boolean() });
export type GitInitResponse = z.infer<typeof GitInitResponse>;

/** The arcremote version that added staging, branch switching, remotes, amend, commit detail and init. */
export const GIT_ACTIONS_SINCE = '1.2.0';
/** The arcremote version that commits the index as staged when a commit names no paths. */
export const GIT_COMMIT_STAGED_SINCE = '1.4.0';

/** The arcremote version that added the read-only file browser routes. */
export const FILES_SINCE = '1.7.0';
/** A folder listing stops here and reports `truncated`. */
export const FILES_DIR_MAX_ENTRIES = 2000;
/** A text file past this size is refused: every line becomes a DOM node in the viewer. */
export const FILE_TEXT_MAX_BYTES = 512 * 1024;
/** The arcremote version that added `files/download`: a file as is, a folder as a zip. */
export const FILES_DOWNLOAD_SINCE = '1.7.1';
/** The arcremote version that added `files/page/<path>`: any file, typed by extension, so an HTML page loads what sits beside it. */
export const FILES_PAGE_SINCE = '1.8.4';
/** The HTML preview's sandbox, as the frame's attribute and the page's CSP: it runs its own scripts but never gets this app's origin. */
export const FILE_PAGE_SANDBOX =
  'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads';
/** A folder zip holding more files and folders than this is refused; it stays under zip's 65,535-entry limit. */
export const FILES_ZIP_MAX_ENTRIES = 50_000;
/** A folder zip whose files add up past this is refused; it keeps every offset under zip's 4 GiB limit. */
export const FILES_ZIP_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** The arcremote version that added creating, uploading, moving and deleting project files. */
export const FILES_WRITE_SINCE = '1.8.5';
/** An uploaded file past this is refused; the server's request body cap is the same. */
export const FILE_UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** `path` is the new entry's own path; its folder must exist and its name must be free. */
export const CreateProjectEntryRequest = z.object({ path: z.string().min(1), kind: z.enum(['dir', 'file']) });
export type CreateProjectEntryRequest = z.infer<typeof CreateProjectEntryRequest>;
/** Renames or moves a file or folder; `to` is its whole new path, which must be free. */
export const MoveProjectEntryRequest = z.object({ from: z.string().min(1), to: z.string().min(1) });
export type MoveProjectEntryRequest = z.infer<typeof MoveProjectEntryRequest>;

export const ProjectFileEntry = z.object({
  name: z.string(),
  /** A symlink takes its target's kind; one that is broken or leaves the project is `other`. */
  kind: z.enum(['dir', 'file', 'other']),
  size: z.number(),
});
export type ProjectFileEntry = z.infer<typeof ProjectFileEntry>;

/** `path` is relative to the project folder, `''` for the folder itself; directories come first. */
export const ProjectFilesResponse = z.object({
  path: z.string(),
  entries: z.array(ProjectFileEntry),
  truncated: z.boolean(),
});
export type ProjectFilesResponse = z.infer<typeof ProjectFilesResponse>;

export const ProjectFileTextResponse = z.object({
  path: z.string(),
  content: z.string(),
  size: z.number(),
});
export type ProjectFileTextResponse = z.infer<typeof ProjectFileTextResponse>;

export const DEPLOY_SCRIPT_MAX_CHARS = 100_000;
export const DEPLOY_PROMPT_MAX_CHARS = 10_000;
const DeployScriptSchema = z
  .string()
  .max(DEPLOY_SCRIPT_MAX_CHARS)
  .refine((script) => script.trim() !== '');

/** Without `script` only the folder is saved. */
export const SaveDeployRequest = z.object({
  cwd: z.string().trim().min(1),
  script: DeployScriptSchema.optional(),
});
export type SaveDeployRequest = z.infer<typeof SaveDeployRequest>;

/** `script` is the one Claude starts from, saved or not; without it Claude writes a new one. */
export const GenerateDeployRequest = z.object({
  cwd: z.string().trim().min(1),
  script: DeployScriptSchema.optional(),
  prompt: z.string().trim().min(1).max(DEPLOY_PROMPT_MAX_CHARS),
});
export type GenerateDeployRequest = z.infer<typeof GenerateDeployRequest>;

/** A script Claude is writing or has written; it is held in memory and reaches the script file only when the user saves it. */
export const DeployGeneration = z.discriminatedUnion('state', [
  z.object({ state: z.literal('running'), cwd: z.string() }),
  z.object({ state: z.literal('done'), cwd: z.string(), script: z.string() }),
  z.object({ state: z.literal('failed'), cwd: z.string(), message: z.string() }),
]);
export type DeployGeneration = z.infer<typeof DeployGeneration>;

export const DeployRun = z.object({
  /** `interrupted`: arcremote itself stopped before the script ended, so its result is unknown. */
  state: z.enum(['running', 'succeeded', 'failed', 'stopped', 'interrupted']),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  /** Set only when `state` is `succeeded` or `failed`. */
  exitCode: z.number().nullable(),
});
export type DeployRun = z.infer<typeof DeployRun>;

export const DeployResponse = z.object({
  /** Absolute; the machine picks it, and the file exists only when `script` is set. */
  scriptPath: z.string(),
  script: z.string().nullable(),
  /** Where the script runs; the project folder until another one is saved. */
  cwd: z.string(),
  lastRun: DeployRun.nullable(),
  /** Null when there is none, or it was saved or discarded; absent from an older arcremote. */
  generation: DeployGeneration.nullable().optional(),
});
export type DeployResponse = z.infer<typeof DeployResponse>;
