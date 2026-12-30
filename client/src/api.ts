import {
  type ApiKeyInfo,
  type ApprovalDecision,
  type ClaudeUsageHistoryResponse,
  type ClaudeUsageResponse,
  type CommandsResponse,
  type ContextUsageResponse,
  type CreateKeyResponse,
  type DeployResponse,
  type DirSearchResponse,
  type DirsResponse,
  type GenerateDeployRequest,
  type GitBranch,
  type GitCommitDetailResponse,
  type GitCommitResponse,
  type GitDiffResponse,
  type GitHeadMessageResponse,
  type GitInitRequest,
  type GitInitResponse,
  type GitLogEntry,
  type GitPushMode,
  type GitRemoteResponse,
  type GitStatusResponse,
  type EffortLevel,
  FILE_UPLOAD_MAX_BYTES,
  IMAGE_REFS_PARAM,
  LAST_EVENT_ID_PARAM,
  type MachineInfo,
  type MachineStatus,
  type MentionsResponse,
  type ModelsResponse,
  type OkResponse,
  type PatchSessionRequest,
  type PermissionMode,
  type Project,
  type ProjectFilesResponse,
  type ProjectFileTextResponse,
  type QuestionAnswers,
  ROUTES,
  type SaveDeployRequest,
  type SendMessageResponse,
  type SessionIdResponse,
  type SessionSummary,
  type SetEffortResponse,
  type SetModelResponse,
  type SetPermissionModeResponse,
  TAIL_PARAM,
  type UpdateMachineRequest,
  type UpdateResponse,
} from '@arcremote/shared/api';
import type { EarlierEventsResponse, HistoryBeforeResponse } from '@arcremote/shared/events';
import type { ImageRef } from '@arcremote/shared/session-reducer';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** The message to show for anything a query or mutation threw. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.';
}

interface ApiInit {
  method?: string;
  /** A plain object is sent as JSON; a `FormData` is sent as multipart. */
  body?: unknown;
  signal?: AbortSignal;
}

export async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: BodyInit | undefined;
  if (init.body instanceof FormData) body = init.body;
  else if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  let res: Response;
  try {
    res = await fetch(path, { method: init.method ?? 'GET', headers, body, signal: init.signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw networkError();
  }
  const json = parseJson(await res.text());
  if (!res.ok) throw apiErrorOf(json, res.status);
  return json as T;
}

function parseJson(text: string): unknown {
  try {
    return text === '' ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

function networkError(): ApiError {
  return new ApiError('network_error', 'Could not reach the server. Check your connection.', 0);
}

/** The `{ code, message }` body of a refused request, with a generic stand-in for whatever else came back. */
function apiErrorOf(json: unknown, status: number): ApiError {
  const error = (json ?? {}) as { code?: unknown; message?: unknown };
  return new ApiError(
    typeof error.code === 'string' ? error.code : 'http_error',
    typeof error.message === 'string' ? error.message : `The request failed (${status}).`,
    status,
  );
}

/** The browser-side URL of a path on a machine's own API. */
export function machinePath(machineId: string, path: string): string {
  return ROUTES.machineProxy(machineId, path);
}

function withQuery(path: string, query: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, value);
  const search = params.toString();
  return search === '' ? path : `${path}?${search}`;
}

export const qk = {
  keys: ['keys'] as const,
  machines: ['machines'] as const,
  machineStatus: (machineId: string) => ['machine', machineId, 'status'] as const,
  models: (machineId: string) => ['machine', machineId, 'models'] as const,
  usage: (machineId: string) => ['machine', machineId, 'usage'] as const,
  usageHistory: (machineId: string) => ['machine', machineId, 'usageHistory'] as const,
  dirs: (machineId: string, path: string | undefined) => ['machine', machineId, 'dirs', path ?? ''] as const,
  dirSearch: (machineId: string, root: string | undefined, q: string) =>
    ['machine', machineId, 'dirSearch', root ?? '', q] as const,
  projects: (machineId: string) => ['machine', machineId, 'projects'] as const,
  sessions: (machineId: string, projectId: string) => ['machine', machineId, 'project', projectId, 'sessions'] as const,
  context: (machineId: string, projectId: string, sessionId: string) =>
    ['machine', machineId, 'project', projectId, 'session', sessionId, 'context'] as const,
  earlierEvents: (machineId: string, projectId: string, sessionId: string, before: string | null) =>
    ['machine', machineId, 'project', projectId, 'session', sessionId, 'earlierEvents', before] as const,
  mentions: (machineId: string, projectId: string, q: string) =>
    ['machine', machineId, 'project', projectId, 'mentions', q] as const,
  commands: (machineId: string, projectId: string) => ['machine', machineId, 'project', projectId, 'commands'] as const,
  git: (machineId: string, projectId: string) => ['machine', machineId, 'project', projectId, 'git'] as const,
  gitStatus: (machineId: string, projectId: string) =>
    ['machine', machineId, 'project', projectId, 'git', 'status'] as const,
  gitDiff: (machineId: string, projectId: string, path: string, staged: boolean) =>
    ['machine', machineId, 'project', projectId, 'git', 'diff', path, staged] as const,
  gitLog: (machineId: string, projectId: string) => ['machine', machineId, 'project', projectId, 'git', 'log'] as const,
  gitBranches: (machineId: string, projectId: string) =>
    ['machine', machineId, 'project', projectId, 'git', 'branches'] as const,
  gitCommitDetail: (machineId: string, projectId: string, hash: string) =>
    ['machine', machineId, 'project', projectId, 'git', 'commit', hash] as const,
  deploy: (machineId: string, projectId: string) => ['machine', machineId, 'project', projectId, 'deploy'] as const,
  files: (machineId: string, projectId: string) => ['machine', machineId, 'project', projectId, 'files'] as const,
  fileDir: (machineId: string, projectId: string, path: string) =>
    ['machine', machineId, 'project', projectId, 'files', 'dir', path] as const,
  fileText: (machineId: string, projectId: string, path: string) =>
    ['machine', machineId, 'project', projectId, 'files', 'text', path] as const,
};

/** Matches every project's `qk.sessions` on a machine, which share no prefix that excludes the project's other keys. */
export const isSessionListKey =
  (machineId: string) =>
  ({ queryKey }: { queryKey: readonly unknown[] }): boolean =>
    queryKey.length === 5 &&
    queryKey[0] === 'machine' &&
    queryKey[1] === machineId &&
    queryKey[2] === 'project' &&
    queryKey[4] === 'sessions';

export const listKeys = () => api<ApiKeyInfo[]>(ROUTES.keys);
export const createKey = (name: string) => api<CreateKeyResponse>(ROUTES.keys, { method: 'POST', body: { name } });
export const deleteKey = (id: string) => api<OkResponse>(ROUTES.key(id), { method: 'DELETE' });

export const listMachines = () => api<MachineInfo[]>(ROUTES.machines);
export const renameMachine = (id: string, name: string) =>
  api<OkResponse>(ROUTES.machineById(id), { method: 'PATCH', body: { name } });
export const deleteMachine = (id: string) => api<OkResponse>(ROUTES.machineById(id), { method: 'DELETE' });

const M = ROUTES.machine;

export const getMachineStatus = (m: string) => api<MachineStatus>(machinePath(m, M.status));
export const listModels = (m: string) => api<ModelsResponse>(machinePath(m, M.models));
export const getClaudeUsage = (m: string) => api<ClaudeUsageResponse>(machinePath(m, M.usage));
export const getClaudeUsageHistory = (m: string) => api<ClaudeUsageHistoryResponse>(machinePath(m, M.usageHistory));
export const listDirs = (m: string, path?: string) => api<DirsResponse>(withQuery(machinePath(m, M.dirs), { path }));
export const searchDirs = (m: string, root: string | undefined, q: string, signal?: AbortSignal) =>
  api<DirSearchResponse>(withQuery(machinePath(m, M.dirSearch), { root, q }), { signal });
export const updateMachine = (m: string, force: boolean) =>
  api<UpdateResponse>(machinePath(m, M.update), { method: 'POST', body: { force } satisfies UpdateMachineRequest });

export const listProjects = (m: string) => api<Project[]>(machinePath(m, M.projects));
export const openProject = (m: string, path: string) =>
  api<Project>(machinePath(m, M.projects), { method: 'POST', body: { path } });
export const removeProject = (m: string, pid: string) =>
  api<OkResponse>(machinePath(m, M.project(pid)), { method: 'DELETE' });

export const listSessions = (m: string, pid: string) => api<SessionSummary[]>(machinePath(m, M.sessions(pid)));

export interface OutgoingMessage {
  text: string;
  images: File[];
}

function messageForm(message: OutgoingMessage, fields: Record<string, string | undefined>): FormData {
  const form = new FormData();
  form.set('text', message.text);
  for (const image of message.images) form.append('images', image, image.name);
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) form.set(key, value);
  return form;
}

export const createSession = (
  m: string,
  pid: string,
  message: OutgoingMessage,
  options: { permissionMode?: PermissionMode; model?: string; effort?: EffortLevel } = {},
) =>
  api<SessionIdResponse>(machinePath(m, M.sessions(pid)), {
    method: 'POST',
    body: messageForm(message, {
      permissionMode: options.permissionMode,
      model: options.model,
      effort: options.effort,
    }),
  });

export const forkSession = (m: string, pid: string, sid: string) =>
  api<SessionIdResponse>(machinePath(m, M.fork(pid, sid)), { method: 'POST' });
export const patchSession = (m: string, pid: string, sid: string, patch: PatchSessionRequest) =>
  api<OkResponse>(machinePath(m, M.session(pid, sid)), { method: 'PATCH', body: patch });
export const deleteSession = (m: string, pid: string, sid: string) =>
  api<OkResponse>(machinePath(m, M.session(pid, sid)), { method: 'DELETE' });

export const sendMessage = (
  m: string,
  pid: string,
  sid: string,
  message: OutgoingMessage,
  options: { force?: boolean; now?: boolean } = {},
) =>
  api<SendMessageResponse>(machinePath(m, M.messages(pid, sid)), {
    method: 'POST',
    body: messageForm(message, {
      force: options.force ? 'true' : undefined,
      // arcremote before 1.1.0 ignores it and queues the message after the turn.
      priority: options.now ? 'now' : undefined,
    }),
  });

export const setPermissionMode = (m: string, pid: string, sid: string, mode: PermissionMode) =>
  api<SetPermissionModeResponse>(machinePath(m, M.permissionMode(pid, sid)), { method: 'POST', body: { mode } });
export const setModel = (m: string, pid: string, sid: string, model: string, effort: EffortLevel | null) =>
  api<SetModelResponse>(machinePath(m, M.model(pid, sid)), { method: 'POST', body: { model, effort } });
export const setEffort = (m: string, pid: string, sid: string, effort: EffortLevel | null) =>
  api<SetEffortResponse>(machinePath(m, M.effort(pid, sid)), { method: 'POST', body: { effort } });
export const interruptSession = (m: string, pid: string, sid: string) =>
  api<OkResponse>(machinePath(m, M.interrupt(pid, sid)), { method: 'POST' });
export const stopTask = (m: string, pid: string, sid: string, taskId: string) =>
  api<OkResponse>(machinePath(m, M.stopTask(pid, sid, taskId)), { method: 'POST' });
export const getContextUsage = (m: string, pid: string, sid: string) =>
  api<ContextUsageResponse>(machinePath(m, M.context(pid, sid)));
export const resolveRequest = (
  m: string,
  pid: string,
  sid: string,
  requestId: string,
  body: ApprovalDecision | QuestionAnswers,
) => api<OkResponse>(machinePath(m, M.request(pid, sid, requestId)), { method: 'POST', body });

/** The SSE endpoint; opened with `EventSource`, which resumes by `Last-Event-ID` on its own. */
export const eventsUrl = (m: string, pid: string, sid: string, lastEventId?: string) =>
  withQuery(machinePath(m, M.events(pid, sid)), {
    [IMAGE_REFS_PARAM]: '1',
    [TAIL_PARAM]: '1',
    [LAST_EVENT_ID_PARAM]: lastEventId,
  });
export const getHistoryBefore = (m: string, pid: string, sid: string, before: string) =>
  api<HistoryBeforeResponse>(withQuery(machinePath(m, M.historyBefore(pid, sid)), { before, [IMAGE_REFS_PARAM]: '1' }));
/** The events a tail replay left out; `before` is its `reset.earlierBefore`. */
export const getEarlierEvents = (m: string, pid: string, sid: string, before: string, signal?: AbortSignal) =>
  api<EarlierEventsResponse>(withQuery(machinePath(m, M.earlierEvents(pid, sid)), { before }), { signal });
/** For an `<img src>`: an image the machine sent as a reference. */
export const sessionImageUrl = (m: string, pid: string, sid: string, image: ImageRef) =>
  machinePath(m, M.sessionImage(pid, sid, image.message, image.index));

export const listCommands = (m: string, pid: string) => api<CommandsResponse>(machinePath(m, M.commands(pid)));
export const listMentions = (m: string, pid: string, q: string, signal?: AbortSignal) =>
  api<MentionsResponse>(withQuery(machinePath(m, M.mentions(pid)), { q }), { signal });

export const gitStatus = (m: string, pid: string) => api<GitStatusResponse>(machinePath(m, M.gitStatus(pid)));
export const gitDiff = (m: string, pid: string, path: string, staged: boolean) =>
  api<GitDiffResponse>(withQuery(machinePath(m, M.gitDiff(pid)), { path, staged: staged ? 'true' : undefined }));
export const gitLog = (m: string, pid: string, limit?: number) =>
  api<GitLogEntry[]>(withQuery(machinePath(m, M.gitLog(pid)), { limit: limit?.toString() }));
export const gitBranches = (m: string, pid: string) => api<GitBranch[]>(machinePath(m, M.gitBranches(pid)));
// Commits the staged index; arcremote before 1.4.0 refuses a commit without paths, so the panel offers it only from that version on.
export const gitCommit = (m: string, pid: string, message: string, amend: boolean) =>
  api<GitCommitResponse>(machinePath(m, M.gitCommit(pid)), {
    method: 'POST',
    body: { message, amend: amend || undefined },
  });
export const gitCommitDetail = (m: string, pid: string, hash: string) =>
  api<GitCommitDetailResponse>(withQuery(machinePath(m, M.gitCommitDetail(pid)), { hash }));
export const gitHeadMessage = (m: string, pid: string) =>
  api<GitHeadMessageResponse>(machinePath(m, M.gitHeadMessage(pid)));
export const gitStage = (m: string, pid: string, paths: string[]) =>
  api<OkResponse>(machinePath(m, M.gitStage(pid)), { method: 'POST', body: { paths } });
export const gitUnstage = (m: string, pid: string, paths: string[]) =>
  api<OkResponse>(machinePath(m, M.gitUnstage(pid)), { method: 'POST', body: { paths } });
export const gitCheckout = (m: string, pid: string, branch: string) =>
  api<OkResponse>(machinePath(m, M.gitCheckout(pid)), { method: 'POST', body: { branch } });
export const gitFetch = (m: string, pid: string) =>
  api<GitRemoteResponse>(machinePath(m, M.gitFetch(pid)), { method: 'POST' });
export const gitPull = (m: string, pid: string, rebase: boolean) =>
  api<GitRemoteResponse>(machinePath(m, M.gitPull(pid)), { method: 'POST', body: { rebase } });
export const gitPush = (m: string, pid: string, mode: GitPushMode) =>
  api<GitRemoteResponse>(machinePath(m, M.gitPush(pid)), { method: 'POST', body: { mode } });
export const gitInit = (m: string, pid: string, body: GitInitRequest) =>
  api<GitInitResponse>(machinePath(m, M.gitInit(pid)), { method: 'POST', body });

export const getDeploy = (m: string, pid: string) => api<DeployResponse>(machinePath(m, M.deploy(pid)));
export const saveDeploy = (m: string, pid: string, body: SaveDeployRequest) =>
  api<DeployResponse>(machinePath(m, M.deploy(pid)), { method: 'PUT', body });
export const runDeploy = (m: string, pid: string) =>
  api<DeployResponse>(machinePath(m, M.deployRun(pid)), { method: 'POST' });
export const stopDeploy = (m: string, pid: string) =>
  api<DeployResponse>(machinePath(m, M.deployStop(pid)), { method: 'POST' });
export const generateDeploy = (m: string, pid: string, body: GenerateDeployRequest) =>
  api<DeployResponse>(machinePath(m, M.deployGenerate(pid)), { method: 'POST', body });
export const discardDeployGeneration = (m: string, pid: string) =>
  api<DeployResponse>(machinePath(m, M.deployGenerate(pid)), { method: 'DELETE' });

export const listProjectDir = (m: string, pid: string, path: string) =>
  api<ProjectFilesResponse>(withQuery(machinePath(m, M.files(pid)), { path }));
export const readProjectTextFile = (m: string, pid: string, path: string) =>
  api<ProjectFileTextResponse>(withQuery(machinePath(m, M.fileText(pid)), { path }));
/** For an `<img src>`: the machine serves only image types here. */
export const projectFileRawUrl = (m: string, pid: string, path: string) =>
  withQuery(machinePath(m, M.fileRaw(pid)), { path });
/** For the HTML preview frame's `src`: the page's relative paths resolve to the files beside it. */
export const projectFilePageUrl = (m: string, pid: string, path: string) => machinePath(m, M.filePage(pid, path));

/** Saves a file, or a folder as a zip, through the browser's own downloads so nothing sits in memory; a first request turns a refusal into an ApiError instead of a failed download. */
export async function downloadProjectPath(m: string, pid: string, path: string): Promise<void> {
  const url = withQuery(machinePath(m, M.fileDownload(pid)), { path });
  const probe = new AbortController();
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: 'application/json' }, signal: probe.signal });
  } catch {
    throw networkError();
  }
  if (!res.ok) throw apiErrorOf(await res.json().catch(() => undefined), res.status);
  // Only the status was wanted: the browser fetches the bytes again, straight to disk.
  probe.abort();
  const link = document.createElement('a');
  link.href = url;
  // Empty, so the name comes from Content-Disposition.
  link.download = '';
  document.body.append(link);
  link.click();
  link.remove();
}

export const createProjectEntry = (m: string, pid: string, path: string, kind: 'dir' | 'file') =>
  api<OkResponse>(machinePath(m, M.fileCreate(pid)), { method: 'POST', body: { path, kind } });
export const moveProjectEntry = (m: string, pid: string, from: string, to: string) =>
  api<OkResponse>(machinePath(m, M.fileMove(pid)), { method: 'POST', body: { from, to } });
export const deleteProjectEntry = (m: string, pid: string, path: string) =>
  api<OkResponse>(withQuery(machinePath(m, M.files(pid)), { path }), { method: 'DELETE' });

/** Sends one file as the raw request body. An XMLHttpRequest because `fetch` reports no upload progress. */
export function uploadProjectFile(
  m: string,
  pid: string,
  path: string,
  file: File,
  options: { overwrite: boolean; signal: AbortSignal; onProgress: (sentBytes: number) => void },
): Promise<void> {
  const { overwrite, signal, onProgress } = options;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (file.size > FILE_UPLOAD_MAX_BYTES) {
      throw new ApiError('file_too_large', `It is larger than ${FILE_UPLOAD_MAX_BYTES / 1024 ** 3} GiB.`, 413);
    }
    const xhr = new XMLHttpRequest();
    const query = { path, size: String(file.size), overwrite: overwrite ? 'true' : undefined };
    xhr.open('PUT', withQuery(machinePath(m, M.fileUpload(pid)), query));
    xhr.setRequestHeader('accept', 'application/json');
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (event) => onProgress(event.loaded);
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort);
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    xhr.onabort = () => reject(signal.reason);
    xhr.onerror = () => reject(networkError());
    xhr.onload = () => {
      const json = parseJson(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      // Every refusal of ours has a JSON body, so a bare 413 is the reverse proxy's own limit.
      else if (xhr.status === 413 && json === undefined) {
        reject(new ApiError('proxy_body_limit', 'The reverse proxy does not accept uploads this large.', 413));
      } else reject(apiErrorOf(json, xhr.status));
    };
    xhr.send(file);
  });
}
