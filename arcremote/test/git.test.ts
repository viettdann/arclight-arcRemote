import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitError, gitCommit, gitDiff, gitStatus } from '../src/git';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'arcremote-git-'));
  dirs.push(dir);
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

test('committing the new path of a staged rename also commits the removal of the old path', async () => {
  const dir = repo();
  git(dir, 'mv', 'a.txt', 'renamed.txt');

  await gitCommit(dir, 'rename', ['renamed.txt']);

  expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  expect(git(dir, 'ls-files').trim().split('\n')).toEqual(['b.txt', 'renamed.txt']);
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
