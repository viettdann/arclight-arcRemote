import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  GitError,
  gitBranches,
  gitCommit,
  gitCommitDetail,
  gitDiff,
  gitFetch,
  gitPull,
  gitPush,
  gitStatus,
  gitUnstage,
} from '../src/git';

const dirs: string[] = [];

const servers: { stop: (force: boolean) => unknown }[] = [];
const globalConfig = process.env.GIT_CONFIG_GLOBAL;

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (globalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = globalConfig;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'arcremote-git-'));
  dirs.push(dir);
  return dir;
}

function script(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** Serves the bare repositories under `root` through `git http-backend`, since git here refuses the `file` transport. */
function serveGit(root: string): (repoDir: string) => string {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = new Uint8Array(await req.arrayBuffer());
      const proc = Bun.spawn({
        cmd: ['git', 'http-backend'],
        env: {
          PATH: process.env.PATH ?? '',
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          REMOTE_USER: 'test',
          REQUEST_METHOD: req.method,
          PATH_INFO: decodeURIComponent(url.pathname),
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: req.headers.get('content-type') ?? '',
          CONTENT_LENGTH: String(body.length),
          HTTP_CONTENT_ENCODING: req.headers.get('content-encoding') ?? '',
          GIT_PROTOCOL: req.headers.get('git-protocol') ?? '',
        },
        stdin: body,
        stdout: 'pipe',
        stderr: 'ignore',
      });
      const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
      const split = Buffer.from(out).indexOf('\r\n\r\n');
      const headers = new Headers();
      let status = 200;
      for (const line of new TextDecoder().decode(out.subarray(0, split)).split('\r\n')) {
        const colon = line.indexOf(':');
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
        else headers.append(name, value);
      }
      return new Response(out.subarray(split + 4), { status, headers });
    },
  });
  servers.push(server);
  return (repoDir) => `http://127.0.0.1:${server.port}/${relative(root, repoDir)}`;
}

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

// For commands that reach `serveGit`: a synchronous spawn would block the server in this same process.
async function gitServed(cwd: string, ...args: string[]): Promise<void> {
  const proc = Bun.spawn(['git', ...args], { cwd, stdout: 'ignore', stderr: 'pipe' });
  const stderr = await new Response(proc.stderr).text();
  if ((await proc.exited) !== 0) throw new Error(`git ${args.join(' ')}: ${stderr}`);
}

function repo(): string {
  const dir = tempDir();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  writeFileSync(join(dir, 'b.txt'), 'b\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

test('a commit holds only the selected files, even when another file is already staged', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.txt'), 'a changed\n');
  writeFileSync(join(dir, 'b.txt'), 'b changed\n');
  git(dir, 'add', 'b.txt');

  const { hash } = await gitCommit(dir, 'only a', ['a.txt']);

  expect(git(dir, 'show', '--name-only', '--format=', hash).trim()).toBe('a.txt');
  // The file staged from a terminal is still staged, not lost and not committed.
  expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('b.txt');
});

test('a commit without paths takes the index as staged, leaving later edits and untracked files out', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.txt'), 'a staged\n');
  git(dir, 'add', 'a.txt');
  writeFileSync(join(dir, 'a.txt'), 'a staged\na edited after\n');
  writeFileSync(join(dir, 'b.txt'), 'b changed\n');
  writeFileSync(join(dir, 'new.txt'), 'new\n');

  const { hash } = await gitCommit(dir, 'staged only', undefined);

  expect(git(dir, 'show', `${hash}:a.txt`)).toBe('a staged\n');
  expect(git(dir, 'show', '--name-only', '--format=', hash).trim()).toBe('a.txt');
  expect(git(dir, 'status', '--porcelain').trimEnd().split('\n')).toEqual([' M a.txt', ' M b.txt', '?? new.txt']);
});

test('committing the new path of a staged rename also commits the removal of the old path', async () => {
  const dir = repo();
  git(dir, 'mv', 'a.txt', 'renamed.txt');

  await gitCommit(dir, 'rename', ['renamed.txt']);

  expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  expect(git(dir, 'ls-files').trim().split('\n')).toEqual(['b.txt', 'renamed.txt']);
});

test('commit detail counts lines under the new path of a rename and none for a binary file', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.txt'), 'a\nb\nc\nd\ne\n');
  writeFileSync(join(dir, 'blob.bin'), Buffer.from([0, 1]));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'second');
  git(dir, 'mv', 'a.txt', 'moved.txt');
  writeFileSync(join(dir, 'moved.txt'), 'a\nb\nc\nd\ne\nf\n');
  writeFileSync(join(dir, 'blob.bin'), Buffer.from([0, 2]));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'third');

  const { files } = await gitCommitDetail(dir, git(dir, 'rev-parse', 'HEAD').trim());

  expect(files).toEqual([
    { status: 'M', path: 'blob.bin', additions: 0, deletions: 0, binary: true },
    { status: 'R', path: 'moved.txt', origPath: 'a.txt', additions: 1, deletions: 0, binary: false },
  ]);
});

test('a commit does not run the signing program the repository configures', async () => {
  const dir = repo();
  const marker = join(dir, 'gpg-ran');
  const program = join(dir, 'gpg.sh');
  writeFileSync(program, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  chmodSync(program, 0o755);
  git(dir, 'config', 'commit.gpgsign', 'true');
  git(dir, 'config', 'gpg.program', program);
  writeFileSync(join(dir, 'a.txt'), 'a changed\n');

  await gitCommit(dir, 'unsigned', ['a.txt']);

  expect(existsSync(marker)).toBe(false);
});

test('a repository that configures a filter program is refused before git can run it', async () => {
  const dir = repo();
  const marker = join(dir, 'filter-ran');
  git(dir, 'config', 'filter.x.clean', `sh -c 'touch "${marker}"; cat'`);
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=x\n');
  writeFileSync(join(dir, 'a.txt'), 'a changed\n');

  for (const run of [
    () => gitStatus(dir),
    () => gitDiff(dir, { path: 'a.txt', staged: false }),
    () => gitCommit(dir, 'with filter', ['a.txt']),
  ]) {
    const error = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(GitError);
    expect((error as GitError).code).toBe('git_failed');
  }
  expect(existsSync(marker)).toBe(false);
});

test('status of a project in a subfolder names that folder and keeps paths from the repository root', async () => {
  const dir = repo();
  mkdirSync(join(dir, 'packages/app'), { recursive: true });
  writeFileSync(join(dir, 'a.txt'), 'a changed\n');
  writeFileSync(join(dir, 'packages/app/a.txt'), 'new\n');

  const status = await gitStatus(join(dir, 'packages/app'));

  expect(status.prefix).toBe('packages/app/');
  expect(status.files.map((file) => file.path)).toEqual(['a.txt', 'packages/app/a.txt']);
  expect((await gitStatus(dir)).prefix).toBe('');
});

test('amending with no files rewrites the message and leaves a staged file out of the commit', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'b.txt'), 'b changed\n');
  git(dir, 'add', 'b.txt');

  await gitCommit(dir, 'first, reworded', [], true);

  expect(git(dir, 'log', '--format=%s').trim()).toBe('first, reworded');
  expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('b.txt');
});

test('unstaging works before the first commit, when there is no HEAD to reset to', async () => {
  const dir = tempDir();
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt');

  await gitUnstage(dir, ['a.txt']);

  expect(git(dir, 'status', '--porcelain').trim()).toBe('?? a.txt');
  expect(existsSync(join(dir, 'a.txt'))).toBe(true);
});

test('a fetch asks the machine credential helpers and never the ones the repository configures', async () => {
  const dir = repo();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('', { status: 401, headers: { 'www-authenticate': 'Basic realm="git"' } }),
  });
  servers.push(server);
  const host = `http://127.0.0.1:${server.port}`;
  const helper = (name: string) => script(join(dir, `${name}.sh`), `touch "${join(dir, name)}"`);
  const config = join(tempDir(), 'gitconfig');
  // The second form is the one `gh auth setup-git` writes: helpers scoped to one host.
  writeFileSync(
    config,
    `[credential]\n\thelper = ${helper('global')}\n[credential "${host}"]\n\thelper = ${helper('global-host')}\n`,
  );
  process.env.GIT_CONFIG_GLOBAL = config;
  git(dir, 'config', 'credential.helper', helper('local'));
  git(dir, 'config', `credential.${host}.helper`, helper('local-host'));
  git(dir, 'remote', 'add', 'origin', `${host}/repo.git`);

  await expect(gitFetch(dir)).rejects.toBeInstanceOf(GitError);

  const ran = ['global', 'global-host', 'local', 'local-host'].filter((name) => existsSync(join(dir, name)));
  expect(ran).toEqual(['global', 'global-host']);
});

test('a pull that stops on a conflict names it, and the next commit concludes the merge', async () => {
  const root = tempDir();
  const bare = join(root, 'origin.git');
  mkdirSync(bare);
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  git(bare, 'config', 'http.receivepack', 'true');
  const dir = repo();
  git(dir, 'remote', 'add', 'origin', serveGit(root)(bare));
  git(dir, 'config', 'pull.rebase', 'false');
  await gitPush(dir, 'set-upstream');
  writeFileSync(join(dir, 'a.txt'), 'remote\n');
  git(dir, 'commit', '-q', '-am', 'remote');
  await gitPush(dir, 'normal');
  git(dir, 'reset', '-q', '--hard', 'HEAD~1');
  writeFileSync(join(dir, 'a.txt'), 'local\n');
  git(dir, 'commit', '-q', '-am', 'local');

  const error = await gitPull(dir, false).then(
    () => null,
    (e: unknown) => e,
  );
  expect((error as GitError).message).toStartWith('CONFLICT');

  writeFileSync(join(dir, 'a.txt'), 'resolved\n');
  await gitCommit(dir, 'merge', ['a.txt']);

  expect(git(dir, 'log', '-1', '--format=%s %p').trim().split(' ')).toHaveLength(3);
  expect(git(dir, 'status', '--porcelain').trim()).toBe('');
});

test('publish sets the upstream, and a pull merges without running a repository merge driver', async () => {
  const root = tempDir();
  const bare = join(root, 'origin.git');
  mkdirSync(bare);
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  git(bare, 'config', 'http.receivepack', 'true');
  const url = serveGit(root)(bare);
  const dir = repo();
  git(dir, 'remote', 'add', 'origin', url);

  await gitPush(dir, 'set-upstream');
  expect(await gitStatus(dir)).toMatchObject({ upstream: 'origin/main', ahead: 0, remoteUrl: url });

  // Another clone moves a.txt and adds a branch; this one changes the same file, so the pull has to merge it.
  const other = join(tempDir(), 'other');
  await gitServed(root, 'clone', '-q', url, other);
  git(other, 'config', 'user.email', 'other@example.com');
  git(other, 'config', 'user.name', 'Other');
  writeFileSync(join(other, 'a.txt'), 'a\nfrom other\n');
  git(other, 'commit', '-q', '-am', 'other');
  await gitServed(other, 'push', '-q', 'origin', 'main', 'main:feature');
  const marker = join(dir, 'driver-ran');
  git(dir, 'config', 'merge.evil.driver', `sh -c 'touch "${marker}"; exit 1'`);
  git(dir, 'config', 'pull.rebase', 'false');
  writeFileSync(join(dir, '.gitattributes'), '*.txt merge=evil\n');
  writeFileSync(join(dir, 'a.txt'), 'local first\na\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'local');

  await gitPull(dir, false);

  expect(existsSync(marker)).toBe(false);
  expect(git(dir, 'show', 'HEAD:a.txt')).toBe('local first\na\nfrom other\n');
  // The remote-only branch is offered once, under the name a checkout would create.
  expect((await gitBranches(dir)).map((b) => `${b.name}:${b.remote}`)).toEqual(['main:false', 'feature:true']);
});

test('a push carries annotated tags on the pushed commits, even with push.followTags off, and leaves other tags behind', async () => {
  const root = tempDir();
  const bare = join(root, 'origin.git');
  mkdirSync(bare);
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  git(bare, 'config', 'http.receivepack', 'true');
  const dir = repo();
  git(dir, 'remote', 'add', 'origin', serveGit(root)(bare));
  git(dir, 'config', 'push.followTags', 'false');
  git(dir, 'config', 'tag.gpgSign', 'false');
  git(dir, 'tag', '-a', 'release', '-m', 'release');
  git(dir, 'tag', 'scratch');
  git(dir, 'switch', '-q', '-c', 'side');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'side');
  git(dir, 'tag', '-a', 'side-release', '-m', 'side');
  git(dir, 'switch', '-q', 'main');

  await gitPush(dir, 'set-upstream');

  expect(git(bare, 'tag', '--list').trim().split('\n')).toEqual(['release']);
});
