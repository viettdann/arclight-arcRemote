import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeployRun } from '@arcremote/shared/api';
import { openDb, putDeployCwd, putDeployRun } from '../src/db';
import { DeployError, DeployRunner, type GenerateScript } from '../src/deploy';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'arcremote-deploy-')));
  dirs.push(base);
  const project = join(base, 'project');
  const target = join(base, 'target');
  mkdirSync(project);
  mkdirSync(target);
  const db = openDb(':memory:');
  const asked: (Parameters<GenerateScript>[0] & PromiseWithResolvers<string>)[] = [];
  const deploys = new DeployRunner(db, join(base, 'data'), (request) => {
    const answer = Promise.withResolvers<string>();
    asked.push({ ...request, ...answer });
    return answer.promise;
  });
  return { base, project, target, db, deploys, asked };
}

async function codeOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof DeployError) return error.code;
    throw error;
  }
  throw new Error('expected a DeployError');
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await Bun.sleep(20);
  }
}

async function finished(deploys: DeployRunner, project: string): Promise<DeployRun> {
  let run: DeployRun | null = null;
  await waitFor(async () => {
    run = (await deploys.get(project)).lastRun;
    return run?.state !== 'running';
  });
  return run as unknown as DeployRun;
}

test('saving with a folder that does not exist is refused and keeps the saved setup', async () => {
  const { base, project, target, deploys } = fixture();
  await deploys.save(project, { cwd: target, script: 'true' });
  expect(await codeOf(deploys.save(project, { cwd: join(base, 'missing'), script: 'false' }))).toBe('not_a_directory');
  expect(await codeOf(deploys.save(project, { cwd: 'relative', script: 'false' }))).toBe('not_a_directory');
  expect(await deploys.get(project)).toMatchObject({ cwd: target, script: 'true\n' });
});

test('the script runs in the chosen folder without the ARCREMOTE_ settings, and its exit code is kept', async () => {
  const { project, target, deploys } = fixture();
  process.env.ARCREMOTE_DEPLOY_TEST = 'secret';
  try {
    await deploys.save(project, { cwd: target, script: 'echo "$PWD|$ARCREMOTE_DEPLOY_TEST" > out\nexit 3' });
    await deploys.run(project);
  } finally {
    delete process.env.ARCREMOTE_DEPLOY_TEST;
  }
  expect(await finished(deploys, project)).toMatchObject({ state: 'failed', exitCode: 3 });
  expect(readFileSync(join(target, 'out'), 'utf8')).toBe(`${target}|\n`);

  await deploys.save(project, { cwd: target, script: 'true' });
  await deploys.run(project);
  expect(await finished(deploys, project)).toMatchObject({ state: 'succeeded', exitCode: 0 });
});

test('two requests at once start the script once, and stopping it reaches what it started', async () => {
  const { project, target, deploys } = fixture();
  await deploys.save(project, { cwd: target, script: 'echo x >> starts\nsleep 60 &\necho $! > child\nwait' });
  const results = await Promise.allSettled([deploys.run(project), deploys.run(project)]);
  expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  const childFile = join(target, 'child');
  await waitFor(() => existsSync(childFile) && readFileSync(childFile, 'utf8').endsWith('\n'));

  await deploys.stop(project);
  expect(await finished(deploys, project)).toMatchObject({ state: 'stopped', exitCode: null });
  expect(readFileSync(join(target, 'starts'), 'utf8')).toBe('x\n');
  const child = Number(readFileSync(childFile, 'utf8'));
  await waitFor(() => {
    try {
      process.kill(child, 0);
      return false;
    } catch {
      return true;
    }
  });
});

test('a run left open by an arcremote that died reads as interrupted, not running', async () => {
  const { project, target, db, deploys } = fixture();
  putDeployCwd(db, project, target);
  putDeployRun(db, project, { startedAt: 1, finishedAt: null, exitCode: null });
  expect((await deploys.get(project)).lastRun?.state).toBe('interrupted');
});

test('removing a project deletes its script and result, but not while the script runs', async () => {
  const { project, target, deploys } = fixture();
  const { scriptPath } = await deploys.save(project, { cwd: target, script: 'sleep 60' });
  await deploys.run(project);
  expect(await codeOf(deploys.remove(project))).toBe('deploy_running');
  expect(existsSync(scriptPath)).toBe(true);

  await deploys.stop(project);
  await finished(deploys, project);
  await deploys.remove(project);
  expect(existsSync(scriptPath)).toBe(false);
  expect(await deploys.get(project)).toMatchObject({ script: null, cwd: project, lastRun: null });
});

test('a generated script waits for the user and reaches the file only when it is saved', async () => {
  const { project, target, deploys, asked } = fixture();
  await deploys.save(project, { cwd: target, script: 'old' });
  await deploys.generate(project, { cwd: target, script: 'my own steps', prompt: 'restart nginx last' });
  expect(asked[0]?.prompt).toContain('my own steps');
  expect(asked[0]?.prompt).toContain('restart nginx last');
  expect(await codeOf(deploys.generate(project, { cwd: target, prompt: 'write it' }))).toBe('deploy_generating');
  asked[0]?.resolve('new');
  await waitFor(async () => (await deploys.get(project)).generation?.state === 'done');
  expect(await deploys.get(project)).toMatchObject({ script: 'old\n', generation: { script: 'new' } });

  expect(await deploys.save(project, { cwd: target, script: 'new' })).toMatchObject({
    script: 'new\n',
    generation: null,
  });
});

test('a discarded generation is aborted, and its late answer does not replace a newer one', async () => {
  const { project, target, deploys, asked } = fixture();
  await deploys.generate(project, { cwd: target, prompt: 'write it' });
  expect((await deploys.discardGeneration(project)).generation).toBeNull();
  expect(asked[0]?.abort.signal.aborted).toBe(true);

  await deploys.generate(project, { cwd: target, prompt: 'write it' });
  asked[0]?.resolve('late');
  await Bun.sleep(0);
  expect((await deploys.get(project)).generation?.state).toBe('running');
  asked[1]?.reject(new Error('Not logged in'));
  await waitFor(async () => (await deploys.get(project)).generation?.state === 'failed');
  expect((await deploys.get(project)).generation).toMatchObject({ message: 'Not logged in' });
});
