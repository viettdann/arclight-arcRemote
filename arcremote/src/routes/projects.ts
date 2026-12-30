import { stat } from 'node:fs/promises';
import {
  type CommandsResponse,
  CreateProjectEntryRequest,
  GenerateDeployRequest,
  GIT_LOG_DEFAULT_LIMIT,
  GIT_LOG_MAX_LIMIT,
  GitCheckoutRequest,
  GitCommitRequest,
  GitInitRequest,
  GitPathsRequest,
  GitPullRequest,
  GitPushRequest,
  type MentionsResponse,
  MoveProjectEntryRequest,
  OpenProjectRequest,
  type Project,
  SaveDeployRequest,
} from '@arcremote/shared/api';
import { rankFileMatches } from '@arcremote/shared/file-rank';
import { type Context, Hono } from 'hono';
import type { AppDeps } from '../app';
import { deleteProject, getProject, listProjects, openProject } from '../db';
import { DeployError } from '../deploy';
import {
  GitError,
  gitBranches,
  gitCheckout,
  gitCommit,
  gitCommitDetail,
  gitDiff,
  gitFetch,
  gitHeadMessage,
  gitInit,
  gitLog,
  gitPull,
  gitPush,
  gitStage,
  gitStatus,
  gitUnstage,
} from '../git';
import {
  createProjectEntry,
  deleteProjectEntry,
  downloadProjectPath,
  listProjectDir,
  moveProjectEntry,
  openProjectImage,
  openProjectPageFile,
  ProjectFileError,
  readProjectTextFile,
  saveProjectUpload,
} from '../project-files';
import { listProjectFiles, RipgrepUnavailableError } from '../ripgrep';
import { resolveUserPath } from '../user-path';

function fail(c: Context, status: 400 | 404 | 409 | 501, code: string, message: string): Response {
  return c.json({ code, message }, status);
}

function projectNotFound(c: Context): Response {
  return fail(c, 404, 'project_not_found', 'This project is no longer open on the machine.');
}

export function projectRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db, manager } = deps;

  app.get('/projects', (c) =>
    c.json(listProjects(db).map((project) => ({ ...project, activity: manager.activityIn(project.path) }))),
  );

  app.post('/projects', async (c) => {
    const body = OpenProjectRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'A folder path is required.');
    const path = resolveUserPath(body.data.path);
    if (path === null) return fail(c, 400, 'not_a_directory', 'The path must be absolute or start with ~.');
    const info = await stat(path).catch(() => null);
    if (!info?.isDirectory()) return fail(c, 400, 'not_a_directory', `${path} is not an existing folder.`);
    return c.json(openProject(db, path));
  });

  app.delete('/projects/:pid', (c) =>
    deploy(c, async (p) => {
      await deps.deploys.remove(p.path);
      deleteProject(db, p.id);
      return { ok: true };
    }),
  );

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

  app.get('/projects/:pid/commands', async (c) => {
    const project = getProject(db, c.req.param('pid'));
    if (!project) return projectNotFound(c);
    return c.json((await deps.manager.commands(project.path)) satisfies CommandsResponse);
  });

  // Every file route resolves the project first, then answers a refused path with its own code.
  const files = async (
    c: Context,
    run: (project: Project, path: string) => Promise<unknown>,
    path = c.req.query('path') ?? '',
  ): Promise<Response> => {
    const project = getProject(db, c.req.param('pid') ?? '');
    if (!project) return projectNotFound(c);
    try {
      const result = await run(project, path);
      return result instanceof Response ? result : c.json(result);
    } catch (error) {
      if (!(error instanceof ProjectFileError)) throw error;
      return c.json({ code: error.code, message: error.message }, error.status);
    }
  };

  app.get('/projects/:pid/files', (c) => files(c, (p, path) => listProjectDir(p.path, path)));
  app.get('/projects/:pid/files/text', (c) => files(c, (p, path) => readProjectTextFile(p.path, path)));
  app.get('/projects/:pid/files/raw', (c) => files(c, (p, path) => openProjectImage(p.path, path)));
  // The file's path is the URL's own path, so a page's relative links and assets resolve to the files beside it.
  app.get('/projects/:pid/files/page/:path{.+}', (c) =>
    files(c, (p, path) => openProjectPageFile(p.path, path), c.req.param('path')),
  );
  app.get('/projects/:pid/files/download', (c) => files(c, (p, path) => downloadProjectPath(p.path, path)));

  const ok = async (run: Promise<void>) => {
    await run;
    return { ok: true };
  };

  app.post('/projects/:pid/files/create', async (c) => {
    const body = CreateProjectEntryRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'A path and a kind, file or dir, are required.');
    return files(c, (p, path) => ok(createProjectEntry(p.path, path, body.data.kind)), body.data.path);
  });

  app.post('/projects/:pid/files/move', async (c) => {
    const body = MoveProjectEntryRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success)
      return fail(c, 400, 'invalid_request', 'The path to move from and the one to move to are required.');
    return files(c, (p, from) => ok(moveProjectEntry(p.path, from, body.data.to)), body.data.from);
  });

  app.delete('/projects/:pid/files', (c) => files(c, (p, path) => ok(deleteProjectEntry(p.path, path))));

  // The body is the file's bytes and nothing else, so it streams to disk without a multipart parser.
  app.put('/projects/:pid/files/upload', (c) => {
    const size = c.req.query('size') ?? '';
    if (!/^\d+$/.test(size)) return fail(c, 400, 'invalid_request', "The file's size in bytes is required.");
    const overwrite = c.req.query('overwrite') === 'true';
    const upload = { body: c.req.raw.body, size: Number(size), overwrite };
    return files(c, (p, path) => ok(saveProjectUpload(p.path, path, upload)));
  });

  const deploy = async (c: Context, run: (project: Project) => Promise<unknown>): Promise<Response> => {
    const project = getProject(db, c.req.param('pid') ?? '');
    if (!project) return projectNotFound(c);
    try {
      return c.json(await run(project));
    } catch (error) {
      if (!(error instanceof DeployError)) throw error;
      return c.json({ code: error.code, message: error.message }, error.status);
    }
  };

  app.get('/projects/:pid/deploy', (c) => deploy(c, (p) => deps.deploys.get(p.path)));

  app.put('/projects/:pid/deploy', async (c) => {
    const body = SaveDeployRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'A folder to run in and a script are required.');
    return deploy(c, (p) => deps.deploys.save(p.path, body.data));
  });

  app.post('/projects/:pid/deploy/run', (c) => deploy(c, (p) => deps.deploys.run(p.path)));

  app.post('/projects/:pid/deploy/stop', (c) => deploy(c, (p) => deps.deploys.stop(p.path)));

  app.post('/projects/:pid/deploy/generate', async (c) => {
    const body = GenerateDeployRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'A folder to run in and a prompt are required.');
    return deploy(c, (p) => deps.deploys.generate(p.path, body.data));
  });

  app.delete('/projects/:pid/deploy/generate', (c) => deploy(c, (p) => deps.deploys.discardGeneration(p.path)));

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

  app.get('/projects/:pid/git/commit-detail', (c) => {
    const hash = c.req.query('hash') ?? '';
    return git(c, (p) => gitCommitDetail(p.path, hash, c.req.raw.signal));
  });

  app.get('/projects/:pid/git/head-message', (c) =>
    git(c, async (p) => ({ message: await gitHeadMessage(p.path, c.req.raw.signal) })),
  );

  // The writing routes take no abort signal: a browser that goes away must not kill git halfway through.
  app.post('/projects/:pid/git/commit', async (c) => {
    const body = GitCommitRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'A commit needs a message and at least one file.');
    return git(c, (p) => gitCommit(p.path, body.data.message, body.data.paths, body.data.amend));
  });

  app.post('/projects/:pid/git/stage', async (c) => {
    const body = GitPathsRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'At least one file path is required.');
    return git(c, (p) => ok(gitStage(p.path, body.data.paths)));
  });

  app.post('/projects/:pid/git/unstage', async (c) => {
    const body = GitPathsRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'At least one file path is required.');
    return git(c, (p) => ok(gitUnstage(p.path, body.data.paths)));
  });

  app.post('/projects/:pid/git/checkout', async (c) => {
    const body = GitCheckoutRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'A branch name is required.');
    return git(c, (p) => ok(gitCheckout(p.path, body.data.branch)));
  });

  app.post('/projects/:pid/git/fetch', (c) => git(c, (p) => gitFetch(p.path)));

  app.post('/projects/:pid/git/pull', async (c) => {
    const body = GitPullRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return fail(c, 400, 'invalid_request', 'rebase must be true or false.');
    return git(c, (p) => gitPull(p.path, body.data.rebase === true));
  });

  app.post('/projects/:pid/git/push', async (c) => {
    const body = GitPushRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return fail(c, 400, 'invalid_request', 'A push mode is required.');
    return git(c, (p) => gitPush(p.path, body.data.mode));
  });

  app.post('/projects/:pid/git/init', async (c) => {
    const body = GitInitRequest.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return fail(c, 400, 'invalid_request', 'The branch and the remote URL must be text.');
    return git(c, (p) => gitInit(p.path, body.data));
  });

  return app;
}
