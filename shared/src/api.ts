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
  installScript: '/install.sh',
  manifest: '/arcremote/manifest.json',
  download: (file: string) => `/arcremote/download/${seg(file)}`,
  machine: {
    status: '/status',
    dirs: '/dirs',
    models: '/models',
    update: '/update',
    projects: '/projects',
    project: (pid: string) => `/projects/${seg(pid)}`,
    mentions: (pid: string) => `/projects/${seg(pid)}/mentions`,
    gitStatus: (pid: string) => `/projects/${seg(pid)}/git/status`,
    gitDiff: (pid: string) => `/projects/${seg(pid)}/git/diff`,
    gitLog: (pid: string) => `/projects/${seg(pid)}/git/log`,
    gitBranches: (pid: string) => `/projects/${seg(pid)}/git/branches`,
    gitCommit: (pid: string) => `/projects/${seg(pid)}/git/commit`,
    sessions: (pid: string) => `/projects/${seg(pid)}/sessions`,
    session: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}`,
    fork: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/fork`,
    messages: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/messages`,
    permissionMode: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/permission-mode`,
    model: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/model`,
    interrupt: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/interrupt`,
    stopTask: (pid: string, sid: string, taskId: string) =>
      `/projects/${seg(pid)}/sessions/${seg(sid)}/tasks/${seg(taskId)}/stop`,
    context: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/context`,
    request: (pid: string, sid: string, requestId: string) =>
      `/projects/${seg(pid)}/sessions/${seg(sid)}/requests/${seg(requestId)}`,
    events: (pid: string, sid: string) => `/projects/${seg(pid)}/sessions/${seg(sid)}/events`,
  },
} as const;

/** Every error body, from the server and from a machine. */
export const ApiErrorBody = z.object({ code: z.string(), message: z.string() });
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

export const PermissionModeSchema = z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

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
  updateAvailable: z.boolean(),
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
  }),
);
export type ModelsResponse = z.infer<typeof ModelsResponse>;

export const DirsResponse = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(z.object({ name: z.string() })),
});
export type DirsResponse = z.infer<typeof DirsResponse>;

export const Project = z.object({ id: z.string(), path: z.string(), name: z.string(), lastOpenedAt: z.number() });
export type Project = z.infer<typeof Project>;
export const ListProjectsResponse = z.array(Project);
export const OpenProjectRequest = z.object({ path: z.string().min(1) });
export type OpenProjectRequest = z.infer<typeof OpenProjectRequest>;

export const UpdateResponse = z.union([UpdateArcremoteResponse, UpdateArcremoteError]);
export type UpdateResponse = z.infer<typeof UpdateResponse>;

export const SessionSummary = z.object({
  sessionId: z.string(),
  kind: z.enum(['web', 'local']),
  summary: z.string(),
  customTitle: z.string().optional(),
  lastModified: z.number(),
  createdAt: z.number().optional(),
  gitBranch: z.string().optional(),
  tag: z.string().optional(),
  archived: z.boolean().optional(),
  state: SessionStateSchema.nullable(),
  /** Web sessions only: the stored mode and model the next start will use, since a session that is not live reports neither on its stream. */
  permissionMode: PermissionModeSchema.optional(),
  model: z.string().nullable().optional(),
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

export const SetModelRequest = z.object({ model: z.string().min(1) });
export type SetModelRequest = z.infer<typeof SetModelRequest>;
export const SetModelResponse = z.object({ model: z.string() });
export type SetModelResponse = z.infer<typeof SetModelResponse>;

/** The slice of `Query.getContextUsage()` the context meter reads; the route returns the SDK's whole result. */
export const ContextUsageResponse = z.looseObject({
  totalTokens: z.number(),
  maxTokens: z.number(),
  percentage: z.number(),
  categories: z.array(z.looseObject({ name: z.string(), tokens: z.number(), kind: z.string().optional() })),
});
export type ContextUsageResponse = z.infer<typeof ContextUsageResponse>;

export const ApprovalDecision = z.object({
  decision: z.enum(['allow', 'allow_always', 'deny']),
  message: z.string().optional(),
});
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;
/** Keyed by each question's `question` text; the value is the chosen labels joined by `, ` or the typed text. */
export const QuestionAnswers = z.object({ answers: z.record(z.string(), z.string()) });
export type QuestionAnswers = z.infer<typeof QuestionAnswers>;
export const ResolveRequestBody = z.union([ApprovalDecision, QuestionAnswers]);
export type ResolveRequestBody = z.infer<typeof ResolveRequestBody>;

const FileMatchRangeSchema = z.object({ start: z.number(), end: z.number() });
export const MentionsResponse = z.object({
  matches: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      nameMatches: z.array(FileMatchRangeSchema),
      dirMatches: z.array(FileMatchRangeSchema),
    }),
  ),
  truncated: z.boolean(),
});
export type MentionsResponse = z.infer<typeof MentionsResponse>;

export const GitStatusResponse = z.object({
  branch: z.string(),
  upstream: z.string().nullable(),
  ahead: z.number(),
  behind: z.number(),
  /** `index` and `worktree` are the porcelain v2 XY letters: `.` unchanged, `?` untracked. */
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

export const GitBranch = z.object({ name: z.string(), current: z.boolean() });
export type GitBranch = z.infer<typeof GitBranch>;
export const GitBranchesResponse = z.array(GitBranch);

export const GitCommitRequest = z.object({
  message: z.string().trim().min(1),
  paths: z.array(z.string().min(1)).min(1),
});
export type GitCommitRequest = z.infer<typeof GitCommitRequest>;
export const GitCommitResponse = z.object({ hash: z.string() });
export type GitCommitResponse = z.infer<typeof GitCommitResponse>;
