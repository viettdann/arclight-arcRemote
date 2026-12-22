import {
  archiveSession,
  deleteSession,
  forkSession,
  getSessionInfo,
  listSessions,
  renameSession,
  tagSession,
  unarchiveSession,
} from '@anthropic-ai/claude-agent-sdk';
import {
  CreateSessionFields,
  IMAGE_MEDIA_TYPES,
  IMAGE_REFS_PARAM,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  PatchSessionRequest,
  type Project,
  ResolveRequestBody,
  SESSIONS_CHANGED,
  type SessionsChangedData,
  type SessionSummary,
  SetEffortRequest,
  SetModelRequest,
  SetPermissionModeRequest,
} from '@arcremote/shared/api';
import { changeStream } from '@arcremote/shared/change-stream';
import { type EarlierEventsResponse, type HistoryBeforeResponse, parseEventId } from '@arcremote/shared/events';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppDeps } from '../app';
import {
  copyTaskEvents,
  copyThinkingSummaries,
  deleteTaskEvents,
  deleteThinkingSummaries,
  deleteWebSession,
  getProject,
  getWebSession,
  insertWebSession,
  listProjects,
  listWebSessionIds,
  setWebSessionLastWrite,
  setWebSessionEffort,
  setWebSessionModel,
  setWebSessionPermissionMode,
} from '../db';
import { optimizeImage } from '../image-optimize';
import { eventWithImageRefs, withImageRefs } from '../session/image-refs';
import type { LiveSession } from '../session/live-session';
import { SessionError } from '../session/session-manager';
import { eventStream, eventStreamCursor, eventStreamOptions } from '../session/sse';

type Image = { mediaType: string; bytes: Uint8Array };

class RouteError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function invalid(message: string): RouteError {
  return new RouteError(400, 'invalid_request', message);
}

// Bun types a request's form data with undici's FormData, so the helpers take that type and not the DOM one.
type Form = Awaited<ReturnType<Request['formData']>>;

// The limits are checked on the uploaded bytes, before optimizing, so an oversized upload is refused rather than shrunk.
async function readImages(form: Form): Promise<Image[]> {
  const files = form.getAll('images').filter((entry) => typeof entry !== 'string');
  if (files.length > MAX_IMAGES) {
    throw new RouteError(400, 'too_many_images', `A message can carry at most ${MAX_IMAGES} images.`);
  }
  const images: Image[] = [];
  for (const file of files) {
    if (!(IMAGE_MEDIA_TYPES as readonly string[]).includes(file.type)) {
      throw new RouteError(
        415,
        'unsupported_media_type',
        `${file.name || 'The image'} is not a PNG, JPEG, WebP or GIF.`,
      );
    }
    if (file.size > MAX_IMAGE_BYTES) {
      throw new RouteError(413, 'image_too_large', `${file.name || 'The image'} is larger than 20 MB.`);
    }
    images.push(await optimizeImage(new Uint8Array(await file.arrayBuffer()), file.type));
  }
  return images;
}

async function readForm(c: Context): Promise<Form> {
  try {
    return await c.req.raw.formData();
  } catch {
    throw invalid('The message must be sent as multipart form data.');
  }
}

function formText(form: Form, name: string): string | undefined {
  const value = form.get(name);
  return typeof value === 'string' ? value : undefined;
}

export function sessionRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db, manager } = deps;

  const projectOf = (c: Context): Project => {
    const project = getProject(db, c.req.param('pid') ?? '');
    if (!project) throw new RouteError(404, 'project_not_found', 'This project is no longer open on the machine.');
    return project;
  };

  const notFound = (): SessionError => new SessionError('session_not_found', 404, 'This session does not exist.');

  const requireSession = async (project: Project, sid: string): Promise<void> => {
    if (!(await manager.exists(project.path, sid))) throw notFound();
  };

  const requireLive = (sid: string): LiveSession => {
    const live = manager.live(sid);
    if (!live) throw new SessionError('session_not_live', 409, 'This session is not running right now.');
    return live;
  };

  const refuseWhileRunning = (sid: string): void => {
    const state = manager.stateOf(sid);
    if (state === 'running' || state === 'requires_action') {
      throw new SessionError('session_running', 409, 'Wait for the current turn to finish, or stop it first.');
    }
  };

  // False when the transcript already moved past `last_write_ms`: a stamp would then hide that outside change.
  const inStepWithStore = async (project: Project, sid: string): Promise<boolean> => {
    const row = getWebSession(db, sid);
    if (!row) return false;
    if (row.lastWriteMs === null) return true;
    const info = await getSessionInfo(sid, { dir: project.path });
    return info === undefined || info.lastModified <= row.lastWriteMs;
  };

  const stampLastWrite = async (project: Project, sid: string): Promise<void> => {
    const info = await getSessionInfo(sid, { dir: project.path });
    if (info) setWebSessionLastWrite(db, sid, info.lastModified);
  };

  app.onError((error, c) => {
    if (error instanceof RouteError) return c.json({ code: error.code, message: error.message }, error.status);
    throw error;
  });

  const storedSettings = (sid: string): Pick<SessionSummary, 'permissionMode' | 'model' | 'effort'> => {
    const row = getWebSession(db, sid);
    return row ? { permissionMode: row.permissionMode, model: row.model, effort: row.effort } : {};
  };

  app.get('/events', (c) =>
    changeStream((send) => {
      const onChange = (dir: string) => {
        // Looked up per event: a project opened after the stream started must still be named.
        const project = listProjects(db).find((p) => p.path === dir);
        if (project) send(SESSIONS_CHANGED, { projectId: project.id } satisfies SessionsChangedData);
      };
      manager.changes.on(SESSIONS_CHANGED, onChange);
      return () => manager.changes.off(SESSIONS_CHANGED, onChange);
    }, c.req.raw.signal),
  );

  app.get('/projects/:pid/sessions', async (c) => {
    const project = projectOf(c);
    const webIds = listWebSessionIds(db);
    const stored = await listSessions({ dir: project.path });
    const sessions: SessionSummary[] = stored.map((s) => ({
      sessionId: s.sessionId,
      kind: webIds.has(s.sessionId) ? 'web' : 'local',
      summary: s.summary,
      customTitle: s.customTitle,
      lastModified: s.lastModified,
      createdAt: s.createdAt,
      gitBranch: s.gitBranch,
      tag: s.tag,
      archived: s.archived,
      state: manager.stateOf(s.sessionId),
      ...storedSettings(s.sessionId),
    }));
    // A session started a moment ago has no transcript on disk yet, and must still be listed.
    const listed = new Set(stored.map((s) => s.sessionId));
    for (const live of manager.liveIn(project.path)) {
      if (listed.has(live.sessionId)) continue;
      sessions.unshift({
        sessionId: live.sessionId,
        kind: 'web',
        summary: live.firstText,
        lastModified: live.startedAt,
        state: live.state,
        ...storedSettings(live.sessionId),
      });
    }
    return c.json(sessions);
  });

  app.post('/projects/:pid/sessions', async (c) => {
    const project = projectOf(c);
    const form = await readForm(c);
    const fields = CreateSessionFields.safeParse({
      text: formText(form, 'text'),
      permissionMode: formText(form, 'permissionMode'),
      model: formText(form, 'model') || undefined,
      effort: formText(form, 'effort') || undefined,
    });
    if (!fields.success) throw invalid('A new session needs a message, a valid permission mode and a valid effort.');
    const images = await readImages(form);
    if (fields.data.text.trim() === '' && images.length === 0) throw invalid('The message is empty.');
    const sessionId = crypto.randomUUID();
    const live = await manager.ensureLive(project.path, sessionId, {
      create: {
        permissionMode: fields.data.permissionMode,
        model: fields.data.model ?? null,
        effort: fields.data.effort ?? null,
      },
    });
    live.send(fields.data.text, images);
    return c.json({ sessionId }, 201);
  });

  app.post('/projects/:pid/sessions/:sid/fork', async (c) => {
    const project = projectOf(c);
    const sid = c.req.param('sid');
    await requireSession(project, sid);
    const fork = await forkSession(sid, { dir: project.path });
    const source = getWebSession(db, sid);
    const info = await getSessionInfo(fork.sessionId, { dir: project.path });
    insertWebSession(db, {
      sessionId: fork.sessionId,
      permissionMode: source?.permissionMode ?? 'bypassPermissions',
      model: source?.model ?? null,
      effort: source?.effort ?? null,
      lastWriteMs: info?.lastModified ?? null,
    });
    copyThinkingSummaries(db, sid, fork.sessionId);
    copyTaskEvents(db, sid, fork.sessionId);
    manager.notifySessionsChanged(project.path);
    return c.json({ sessionId: fork.sessionId }, 201);
  });

  app.patch('/projects/:pid/sessions/:sid', async (c) => {
    const project = projectOf(c);
    const sid = c.req.param('sid');
    const body = PatchSessionRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) throw invalid('Expected a title, a tag or an archived flag.');
    await requireSession(project, sid);
    refuseWhileRunning(sid);
    const options = { dir: project.path };
    const stamp = await inStepWithStore(project, sid);
    if (body.data.title !== undefined) {
      const title = body.data.title.trim();
      if (title === '') throw new RouteError(400, 'invalid_title', 'The title cannot be empty.');
      await renameSession(sid, title, options);
    }
    if (body.data.tag !== undefined) await tagSession(sid, body.data.tag, options);
    if (body.data.archived === true) await archiveSession(sid, options);
    if (body.data.archived === false) await unarchiveSession(sid, options);
    // These calls write the transcript, so the outside-change check must not mistake them for a terminal's edits.
    if (stamp) await stampLastWrite(project, sid);
    manager.notifySessionsChanged(project.path);
    return c.json({ ok: true });
  });

  app.delete('/projects/:pid/sessions/:sid', async (c) => {
    const project = projectOf(c);
    const sid = c.req.param('sid');
    await requireSession(project, sid);
    refuseWhileRunning(sid);
    await manager.live(sid)?.close();
    await deleteSession(sid, { dir: project.path });
    deleteWebSession(db, sid);
    deleteThinkingSummaries(db, sid);
    deleteTaskEvents(db, sid);
    manager.notifySessionsChanged(project.path);
    return c.json({ ok: true });
  });

  app.post('/projects/:pid/sessions/:sid/messages', async (c) => {
    const project = projectOf(c);
    const sid = c.req.param('sid');
    const form = await readForm(c);
    const text = formText(form, 'text') ?? '';
    const force = formText(form, 'force') === 'true';
    const now = formText(form, 'priority') === 'now';
    const images = await readImages(form);
    if (text.trim() === '' && images.length === 0) throw invalid('The message is empty.');
    const live = await manager.ensureLive(project.path, sid, { force });
    return c.json({ uuid: now ? await live.sendNow(text, images) : live.send(text, images) }, 202);
  });

  // On a live session the SDK decides the value; on a stopped web session the row carries it to the next start.
  const stoppedWebSession = async (project: Project, sid: string): Promise<void> => {
    if (getWebSession(db, sid)) return;
    await requireSession(project, sid);
    throw new SessionError('session_is_local', 409, 'This session belongs to a terminal. Continue it on web first.');
  };

  app.post('/projects/:pid/sessions/:sid/permission-mode', async (c) => {
    const project = projectOf(c);
    const sid = c.req.param('sid');
    const body = SetPermissionModeRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) throw invalid('Unknown permission mode.');
    const live = manager.live(sid);
    if (live) return c.json({ mode: await live.setPermissionMode(body.data.mode) });
    await stoppedWebSession(project, sid);
    setWebSessionPermissionMode(db, sid, body.data.mode);
    manager.notifySessionsChanged(project.path);
    return c.json({ mode: body.data.mode });
  });

  app.post('/projects/:pid/sessions/:sid/model', async (c) => {
    const project = projectOf(c);
    const sid = c.req.param('sid');
    const body = SetModelRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) throw invalid('A model is required.');
    const live = manager.live(sid);
    if (live) return c.json(await live.setModel(body.data.model, body.data.effort));
    await stoppedWebSession(project, sid);
    setWebSessionModel(db, sid, body.data.model);
    if (body.data.effort !== undefined) setWebSessionEffort(db, sid, body.data.effort);
    manager.notifySessionsChanged(project.path);
    return c.json({ model: body.data.model, effort: body.data.effort ?? getWebSession(db, sid)?.effort ?? null });
  });

  app.post('/projects/:pid/sessions/:sid/effort', async (c) => {
    const project = projectOf(c);
    const sid = c.req.param('sid');
    const body = SetEffortRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) throw invalid('A valid effort level is required.');
    const live = manager.live(sid);
    if (live) return c.json({ effort: await live.setEffort(body.data.effort) });
    await stoppedWebSession(project, sid);
    setWebSessionEffort(db, sid, body.data.effort);
    manager.notifySessionsChanged(project.path);
    return c.json({ effort: body.data.effort });
  });

  app.post('/projects/:pid/sessions/:sid/interrupt', async (c) => {
    projectOf(c);
    await requireLive(c.req.param('sid')).interrupt();
    return c.json({ ok: true });
  });

  app.post('/projects/:pid/sessions/:sid/tasks/:taskId/stop', async (c) => {
    projectOf(c);
    await requireLive(c.req.param('sid')).stopTask(c.req.param('taskId'));
    return c.json({ ok: true });
  });

  app.get('/projects/:pid/sessions/:sid/context', async (c) => {
    projectOf(c);
    return c.json(await requireLive(c.req.param('sid')).contextUsage());
  });

  app.post('/projects/:pid/sessions/:sid/requests/:requestId', async (c) => {
    projectOf(c);
    const body = ResolveRequestBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) throw invalid('Expected a decision or a set of answers.');
    const live = manager.live(c.req.param('sid'));
    if (!live) throw new SessionError('request_not_found', 404, 'This request is no longer waiting for an answer.');
    live.resolveRequest(c.req.param('requestId'), body.data);
    return c.json({ ok: true });
  });

  app.get('/projects/:pid/sessions/:sid/events', async (c) => {
    const project = projectOf(c);
    const log = await manager.open(project.path, c.req.param('sid'));
    return eventStream(log, eventStreamCursor(c.req.raw), c.req.raw.signal, eventStreamOptions(c.req.raw));
  });

  app.get('/projects/:pid/sessions/:sid/events/earlier', async (c) => {
    const project = projectOf(c);
    const cursor = parseEventId(c.req.query('before') ?? '');
    if (cursor === null) throw invalid('Name the event to read before with `before`.');
    const log = await manager.open(project.path, c.req.param('sid'));
    const events = log.epoch === cursor.epoch ? log.before(cursor.seq) : null;
    if (events === null) {
      throw new SessionError('events_gone', 410, 'The conversation changed while it was loading. Reload the page.');
    }
    return c.json({ events: events.map(eventWithImageRefs) } satisfies EarlierEventsResponse);
  });

  app.get('/projects/:pid/sessions/:sid/images/:message/:index', async (c) => {
    const project = projectOf(c);
    const index = Number(c.req.param('index'));
    const { mediaType, data } = await manager.image(project.path, c.req.param('sid'), c.req.param('message'), index);
    return new Response(Buffer.from(data, 'base64'), {
      headers: { 'content-type': mediaType, 'cache-control': 'private, max-age=31536000, immutable' },
    });
  });

  app.get('/projects/:pid/sessions/:sid/history', async (c) => {
    const project = projectOf(c);
    const before = c.req.query('before');
    if (!before) throw invalid('Name the compaction to read before with `before`.');
    const messages = await manager.historyBefore(project.path, c.req.param('sid'), before);
    const refs = c.req.query(IMAGE_REFS_PARAM) === '1';
    return c.json({ messages: refs ? messages.map(withImageRefs) : messages } satisfies HistoryBeforeResponse);
  });

  return app;
}
