import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import {
  GIT_LOG_DEFAULT_LIMIT,
  GIT_LOG_MAX_LIMIT,
  GitCommitRequest,
  type MentionsResponse,
  OpenProjectRequest,
  type Project,
} from '@arcremote/shared/api';
import { rankFileMatches } from '@arcremote/shared/file-rank';
import { type Context, Hono } from 'hono';
import type { AppDeps } from '../app';
import { deleteProject, getProject, listProjects, openProject } from '../db';
import { GitError, gitBranches, gitCommit, gitDiff, gitLog, gitStatus } from '../git';
import { listProjectFiles, RipgrepUnavailableError } from '../mentions';

function fail(c: Context, status: 400 | 404 | 409 | 501, code: string, message: string): Response {
  return c.json({ code, message }, status);
}

function projectNotFound(c: Context): Response {
  return fail(c, 404, 'project_not_found', 'This project is no longer open on the machine.');
}

export function projectRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;

  app.get('/projects', (c) => c.json(listProjects(db)));

  app.post('/projects', async (c) => {
    const body = OpenProjectRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'A folder path is required.');
    if (!isAbsolute(body.data.path))
      return fail(c, 400, 'not_a_directory', 'The path must be an absolute folder path.');
    const path = resolve(body.data.path);
    const info = await stat(path).catch(() => null);
    if (!info?.isDirectory()) return fail(c, 400, 'not_a_directory', `${path} is not an existing folder.`);
    return c.json(openProject(db, path));
  });

  app.delete('/projects/:pid', (c) => {
    if (!deleteProject(db, c.req.param('pid'))) return projectNotFound(c);
    return c.json({ ok: true });
  });

  app.get('/projects/:pid/mentions', async (c) => {
    const project = getProject(db, c.req.param('pid'));
    if (!project) return projectNotFound(c);
    const q = c.req.query('q') ?? '';
    try {
      const { files, truncated } = await listProjectFiles(project.path, q, { signal: c.req.raw.signal });
      const body: MentionsResponse = { matches: rankFileMatches(files, q), truncated };
      return c.json(body);
    } catch (error) {
      if (error instanceof RipgrepUnavailableError) {
        return fail(c, 501, 'ripgrep_unavailable', 'ripgrep is not installed on this machine.');
      }
      throw error;
    }
  });

  // Every git route resolves the project first, then maps the two git failures onto their documented codes.
  const git = async <T>(c: Context, run: (project: Project) => Promise<T>): Promise<Response> => {
    const project = getProject(db, c.req.param('pid') ?? '');
    if (!project) return projectNotFound(c);
    try {
      return c.json(await run(project));
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      if (error.code === 'not_a_repository')
        return fail(c, 409, 'not_a_repository', 'This folder is not a git repository.');
      return fail(c, 400, 'git_failed', error.message);
    }
  };

  app.get('/projects/:pid/git/status', (c) => git(c, (p) => gitStatus(p.path, c.req.raw.signal)));

  app.get('/projects/:pid/git/diff', (c) => {
    const path = c.req.query('path') ?? '';
    if (path === '') return Promise.resolve(fail(c, 400, 'invalid_request', 'A file path is required.'));
    const staged = c.req.query('staged') === 'true';
    return git(c, (p) => gitDiff(p.path, { path, staged }, c.req.raw.signal));
  });

  app.get('/projects/:pid/git/log', (c) => {
    const raw = Number(c.req.query('limit') ?? GIT_LOG_DEFAULT_LIMIT);
    const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, GIT_LOG_MAX_LIMIT) : GIT_LOG_DEFAULT_LIMIT;
    return git(c, (p) => gitLog(p.path, limit, c.req.raw.signal));
  });

  app.get('/projects/:pid/git/branches', (c) => git(c, (p) => gitBranches(p.path, c.req.raw.signal)));

  app.post('/projects/:pid/git/commit', async (c) => {
    const body = GitCommitRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'A commit needs a message and at least one file.');
    return git(c, (p) => gitCommit(p.path, body.data.message, body.data.paths));
  });

  return app;
}
