import { expect, test } from 'bun:test';
import type {
  CanUseTool,
  getSessionInfo,
  getSessionMessages,
  Options,
  SDKMessage,
  SessionMessage,
  SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import { ResolveRequestBody, SESSIONS_CHANGED } from '@arcremote/shared/api';
import { initialSessionState, reduceSessionBatch } from '@arcremote/shared/session-reducer';
import {
  type ArcremoteDb,
  getWebSession,
  insertWebSession,
  listClaudeUsageSamples,
  openDb,
  putKnownTerminalCommands,
  recordClaudeUsageSample,
  setWebSessionEffort,
  setWebSessionModel,
} from '../src/db';
import type { QueryFn } from '../src/session/live-session';
import { eventStream } from '../src/session/sse';
import { claudeUsageResponse, claudeUsageSample, SessionManager } from '../src/session/session-manager';

const SID = '22222222-2222-4222-8222-222222222222';
const DIR = '/project';
const MINUTE = 60_000;
const IDLE_MS = 10 * MINUTE;

// Stands in for one Claude Code process: the test feeds it messages and decides when it exits.
class FakeProcess {
  private readonly queue: SDKMessage[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  closeCalls = 0;
  /** Control calls, with user turns added by `recordSends`, in the order they happened. */
  readonly calls: string[] = [];
  backgroundRefused = false;
  /** Runs inside `backgroundTasks`, before it settles. */
  duringBackground: (() => void) | undefined;

  constructor(
    readonly options: Options,
    private readonly exitOnClose: boolean,
  ) {}

  async backgroundTasks(): Promise<boolean> {
    this.calls.push('background');
    this.duringBackground?.();
    if (this.backgroundRefused) throw new Error('background tasks are disabled');
    return true;
  }

  async interrupt(): Promise<void> {
    this.calls.push('interrupt');
  }

  emit(message: Record<string, unknown>): void {
    this.queue.push({ session_id: SID, uuid: crypto.randomUUID(), ...message } as unknown as SDKMessage);
    this.wake?.();
  }

  exit(): void {
    this.ended = true;
    this.wake?.();
  }

  close(): void {
    this.closeCalls += 1;
    if (this.exitOnClose) this.exit();
  }

  commands: SlashCommand[] = [];

  async initializationResult(): Promise<{ commands: SlashCommand[]; models: never[] }> {
    return { commands: this.commands, models: [] };
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage, void> {
    while (true) {
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = undefined;
    }
  }
}

function userTurn(uuid: string, text: string): SessionMessage {
  return {
    type: 'user',
    uuid,
    session_id: SID,
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    parent_agent_id: null,
  } as SessionMessage;
}

// Claude Code's store as the manager sees it: a transcript and its modification time, both changed by the test.
function setup(options: { exitOnClose?: boolean; db?: ArcremoteDb; usage?: unknown; commands?: SlashCommand[] } = {}) {
  const db = options.db ?? openDb(':memory:');
  const processes: FakeProcess[] = [];
  const store: { transcript: SessionMessage[]; lastModified: number | undefined } = {
    transcript: [],
    lastModified: undefined,
  };
  const query = ((params: { options: Options }) => {
    const proc = new FakeProcess(params.options, options.exitOnClose ?? true);
    if (options.commands !== undefined) proc.commands = options.commands;
    if (options.usage !== undefined) {
      Object.assign(proc, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => options.usage });
    }
    processes.push(proc);
    return proc;
  }) as unknown as QueryFn;
  const manager = new SessionManager({
    db,
    machineId: 'test-machine',
    clientApp: 'arcremote/test',
    idleMs: IDLE_MS,
    sdk: {
      query,
      getSessionMessages: (async (_id: string, opts?: { limit?: number }) =>
        store.transcript.slice(0, opts?.limit ?? store.transcript.length)) as unknown as typeof getSessionMessages,
      listSubagents: async () => [],
      getSubagentMessages: async () => [],
      getSessionInfo: (async () =>
        store.lastModified === undefined
          ? undefined
          : {
              sessionId: SID,
              summary: 'a session',
              lastModified: store.lastModified,
            }) as unknown as typeof getSessionInfo,
    },
  });
  return { db, manager, processes, store };
}

async function codeOf(attempt: Promise<unknown>): Promise<string | undefined> {
  try {
    await attempt;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

// Lets the message loop of a fake process deliver what the test just emitted.
function delivered(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test('two concurrent ensureLive calls for a cold web session start one process', async () => {
  const { db, manager, processes, store } = setup();
  insertWebSession(db, { sessionId: SID, permissionMode: 'default', lastWriteMs: 100 });
  store.transcript = [userTurn('u-1', 'hello')];
  store.lastModified = 100;

  const [first, second] = await Promise.all([manager.ensureLive(DIR, SID), manager.ensureLive(DIR, SID)]);

  expect(second).toBe(first);
  expect(processes.length).toBe(1);
  await manager.closeAll();
});

test('a session with a transcript but no web_sessions row answers session_is_local', async () => {
  const { manager, processes, store } = setup();
  store.transcript = [userTurn('u-1', 'from a terminal')];
  store.lastModified = 100;

  expect(await codeOf(manager.ensureLive(DIR, SID))).toBe('session_is_local');
  expect(processes.length).toBe(0);
});

test('a transcript newer than last_write_ms needs force, and the forced start shows the outside turn', async () => {
  const { db, manager, processes, store } = setup();
  insertWebSession(db, { sessionId: SID, permissionMode: 'default', lastWriteMs: 100 });
  store.transcript = [userTurn('u-1', 'asked on the web')];
  store.lastModified = 100;
  // A viewer has the session open, so its log is cached when the terminal continues the session.
  const viewed = await manager.open(DIR, SID);
  let streamEnded = false;
  viewed.subscribe(
    () => {},
    () => {
      streamEnded = true;
    },
  );
  store.transcript = [...store.transcript, userTurn('u-2', 'asked in a terminal')];
  store.lastModified = 200;

  expect(await codeOf(manager.ensureLive(DIR, SID))).toBe('session_changed_outside');
  expect(processes.length).toBe(0);

  const live = await manager.ensureLive(DIR, SID, { force: true });
  const history = live.log.since(0).flatMap((event) => (event.type === 'history' ? [event.message.uuid] : []));
  expect(history).toEqual(['u-1', 'u-2']);
  // The viewer's stream ends so that it reconnects to the new log, whose different epoch resets it.
  expect(streamEnded).toBe(true);
  expect(live.log.epoch).not.toBe(viewed.epoch);
  expect(await manager.open(DIR, SID)).toBe(live.log);
  await manager.closeAll();
});

test('a created session whose process exits without a transcript is created again on the next send', async () => {
  const { manager, processes } = setup();
  const first = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  processes[0]?.exit();
  await first.closed;

  const second = await manager.ensureLive(DIR, SID);
  second.send('try again', []);

  expect(processes.length).toBe(2);
  expect(processes[1]?.options.sessionId).toBe(SID);
  expect(processes[1]?.options.resume).toBeUndefined();
  await manager.closeAll();
});

test('an effort changed while the session is stopped is what the next process and its log report', async () => {
  const { db, manager, processes } = setup();
  const first = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default', effort: 'xhigh' } });
  expect(processes[0]?.options.effort).toBe('xhigh');
  processes[0]?.exit();
  await first.closed;

  setWebSessionEffort(db, SID, 'low');
  const second = await manager.ensureLive(DIR, SID);
  const efforts = (await manager.open(DIR, SID))
    .since(0)
    .flatMap((event) => (event.type === 'sdk' && 'effort' in event.message ? [event.message.effort] : []));

  expect(processes[1]?.options.effort).toBe('low');
  expect(efforts.at(-1)).toBe('low');
  processes[1]?.exit();
  await second.closed;

  setWebSessionEffort(db, SID, null);
  const third = await manager.ensureLive(DIR, SID);
  const reset = (await manager.open(DIR, SID))
    .since(0)
    .flatMap((event) => (event.type === 'sdk' && 'effort' in event.message ? [event.message.effort] : []));
  expect(processes[2]?.options.effort).toBeUndefined();
  expect(reset.at(-1)).toBeNull();
  processes[2]?.exit();
  await third.closed;
  await manager.closeAll();
});

test('a model changed while the session is stopped is what the next process and its log report before any turn', async () => {
  const { db, manager, processes } = setup();
  const first = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default', model: 'fable' } });
  processes[0]?.emit({ type: 'system', subtype: 'init', model: 'claude-fable-5-2', permissionMode: 'default' });
  await delivered();
  processes[0]?.exit();
  await first.closed;

  setWebSessionModel(db, SID, 'opus');
  await manager.ensureLive(DIR, SID);
  const log = (await manager.open(DIR, SID)).since(0);

  expect(processes[1]?.options.model).toBe('opus');
  expect(reduceSessionBatch(initialSessionState, log).model).toBe('opus');
  await manager.closeAll();
});

test('a send while an idle close is in progress goes to a fresh process', async () => {
  const { manager, processes, store } = setup({ exitOnClose: false });
  const first = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  store.transcript = [userTurn('u-1', 'hello')];
  store.lastModified = 100;
  manager.closeIdle(Date.now() + IDLE_MS + MINUTE);
  expect(processes[0]?.closeCalls).toBe(1);

  // The old process has been told to stop and has not exited yet.
  const pending = manager.ensureLive(DIR, SID);
  processes[0]?.exit();
  const second = await pending;

  expect(second).not.toBe(first);
  expect(typeof second.send('still here', [])).toBe('string');
  expect(processes.length).toBe(2);
  expect(processes[1]?.options.resume).toBe(SID);
  processes[1]?.exit();
  await manager.closeAll();
});

test('the transcript write of a closing process is not activity, and a later outside write is', async () => {
  const { db, manager, processes, store } = setup();
  const live = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  live.send('work', []);
  const sentAt = getWebSession(db, SID)?.lastTurnAt ?? 0;
  await Bun.sleep(5);
  processes[0]?.emit({ type: 'result', subtype: 'success' });
  processes[0]?.emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  await delivered();
  const finishedAt = getWebSession(db, SID)?.lastTurnAt ?? 0;
  expect(finishedAt).toBeGreaterThan(sentAt);

  const closedAt = finishedAt + IDLE_MS;
  store.lastModified = closedAt;
  manager.closeIdle(Date.now() + IDLE_MS + MINUTE);
  await live.closed;
  // The list can be read before the exit's stamp is stored.
  expect(manager.lastActivityOf(SID, closedAt)).toBe(finishedAt);
  await manager.closeAll();
  expect(manager.lastActivityOf(SID, closedAt)).toBe(finishedAt);

  expect(manager.lastActivityOf(SID, closedAt + MINUTE)).toBe(closedAt + MINUTE);
});

test('closeIdle waits for no subscriber, an idle state, no pending request and no live task, then stamps the exit', async () => {
  const { db, manager, processes, store } = setup();
  const live = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  const proc = processes[0] as FakeProcess;
  const later = () => Date.now() + IDLE_MS + MINUTE;
  const stillOpen = () => {
    manager.closeIdle(later());
    return proc.closeCalls === 0;
  };

  const unsubscribe = live.log.subscribe(() => {});
  expect(stillOpen()).toBe(true);
  unsubscribe();

  live.send('work', []);
  expect(live.state).toBe('running');
  expect(stillOpen()).toBe(true);

  proc.emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  await delivered();
  const canUseTool = proc.options.canUseTool as CanUseTool;
  const answer = canUseTool(
    'Bash',
    { command: 'ls' },
    { signal: new AbortController().signal, toolUseID: 'toolu_1', requestId: 'req_1' },
  );
  expect(live.hasPendingRequest).toBe(true);
  expect(stillOpen()).toBe(true);
  const requestId = live.log
    .since(0)
    .flatMap((event) => (event.type === 'request' ? [event.request.requestId] : []))[0];
  live.resolveRequest(requestId ?? '', { decision: 'allow' });
  await answer;

  const task = { task_id: 't-1', task_type: 'local_bash', description: 'a build' };
  proc.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [task] });
  await delivered();
  expect(stillOpen()).toBe(true);
  proc.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  await delivered();

  // All four are clear, but only since a moment ago: a tick inside the idle period must not close the session.
  manager.closeIdle(Date.now() + IDLE_MS - MINUTE);
  expect(proc.closeCalls).toBe(0);

  store.transcript = [userTurn('u-1', 'work')];
  store.lastModified = 300;
  manager.closeIdle(later());
  expect(proc.closeCalls).toBe(1);
  await manager.closeAll();
  expect(manager.live(SID)).toBeNull();
  expect(getWebSession(db, SID)?.lastWriteMs).toBe(300);
});

test('answers with annotations reach the AskUserQuestion input', async () => {
  const { manager, processes } = setup();
  const live = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  const proc = processes[0] as FakeProcess;
  const canUseTool = proc.options.canUseTool as CanUseTool;
  const questions = [{ question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }];
  const answer = canUseTool(
    'AskUserQuestion',
    { questions },
    { signal: new AbortController().signal, toolUseID: 'toolu_q', requestId: 'req_q' },
  );
  const requestId = live.log
    .since(0)
    .flatMap((event) => (event.type === 'request' ? [event.request.requestId] : []))[0];
  const annotations = { 'Which?': { notes: 'keep it small', preview: 'A preview' } };
  live.resolveRequest(requestId ?? '', ResolveRequestBody.parse({ answers: { 'Which?': 'A' }, annotations }));
  expect(await answer).toMatchObject({
    behavior: 'allow',
    updatedInput: { questions, answers: { 'Which?': 'A' }, annotations },
  });
  await manager.closeAll();
});

test('only the bypassPermissions variant of the canUseTool-shadowed warning is dropped', async () => {
  const seen: string[] = [];
  const onWarning = (warning: Error) => seen.push(warning.message);
  process.on('warning', onWarning);
  try {
    process.emitWarning("canUseTool will not be invoked: permissionMode 'bypassPermissions' auto-approves", {
      code: 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED',
    });
    process.emitWarning('canUseTool will not be invoked for: Bash. Bare allowedTools entries auto-approve', {
      code: 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED',
    });
    process.emitWarning('unrelated', { type: 'DeprecationWarning', code: 'OTHER' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    process.off('warning', onWarning);
  }
  expect(seen).toEqual([
    'canUseTool will not be invoked for: Bash. Bare allowedTools entries auto-approve',
    'unrelated',
  ]);
});

type Live = Awaited<ReturnType<SessionManager['ensureLive']>>;

// Logged as the turn is handed over, so a send is ordered against the control calls around it.
function recordSends(live: Live, proc: FakeProcess): void {
  live.log.subscribe((event) => {
    if (event.type !== 'sdk' || event.message.type !== 'user') return;
    const { priority } = event.message as { priority?: string };
    proc.calls.push(`send:${priority ?? 'next'}`);
  });
}

async function runningSession(manager: SessionManager, processes: FakeProcess[]) {
  const live = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  live.send('work', []);
  const proc = processes[0] as FakeProcess;
  recordSends(live, proc);
  return { live, proc };
}

function openRequest(proc: FakeProcess): void {
  const canUseTool = proc.options.canUseTool as CanUseTool;
  void canUseTool(
    'Bash',
    { command: 'ls' },
    { signal: new AbortController().signal, toolUseID: 'toolu_1', requestId: 'req_1' },
  );
}

test('sendNow on a running turn backgrounds its tools and sends at priority now', async () => {
  const { manager, processes } = setup();
  const { live, proc } = await runningSession(manager, processes);

  await live.sendNow('change of plan', []);

  expect(proc.calls).toEqual(['background', 'send:now']);
  await manager.closeAll();
});

test('sendNow interrupts first when background tasks are disabled', async () => {
  const { manager, processes } = setup();
  const { live, proc } = await runningSession(manager, processes);
  proc.backgroundRefused = true;

  await live.sendNow('change of plan', []);

  expect(proc.calls).toEqual(['background', 'interrupt', 'send:next']);
  await manager.closeAll();
});

test('sendNow interrupts instead of a now cut while a permission request is open', async () => {
  const { manager, processes } = setup();
  const { live, proc } = await runningSession(manager, processes);
  openRequest(proc);

  await live.sendNow('change of plan', []);

  expect(proc.calls).toEqual(['interrupt', 'send:next']);
  await manager.closeAll();
});

test('sendNow interrupts when a permission request opens while tools are backgrounded', async () => {
  const { manager, processes } = setup();
  const { live, proc } = await runningSession(manager, processes);
  proc.duringBackground = () => openRequest(proc);

  await live.sendNow('change of plan', []);

  expect(proc.calls).toEqual(['background', 'interrupt', 'send:next']);
  await manager.closeAll();
});

test('sendNow on an idle session sends a plain turn', async () => {
  const { manager, processes } = setup();
  const live = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  const proc = processes[0] as FakeProcess;
  recordSends(live, proc);

  await live.sendNow('hello', []);

  expect(proc.calls).toEqual(['send:next']);
  await manager.closeAll();
});

function command(name: string): SlashCommand {
  return { name, description: '', argumentHint: '' };
}

test('commands are probed once in the project folder, cached, and returned without terminal-only names', async () => {
  const db = openDb(':memory:');
  putKnownTerminalCommands(db, ['exit']);
  const { manager, processes } = setup({ db, commands: [command('exit'), command('arc-kit:debug')] });

  const [first, second] = await Promise.all([manager.commands(DIR), manager.commands(DIR)]);
  await manager.commands(DIR);

  expect(first.map((c) => c.name)).toEqual(['arc-kit:debug']);
  expect(second).toEqual(first);
  expect(processes).toHaveLength(1);
  expect((processes[0] as FakeProcess).options.cwd).toBe(DIR);
});

test("a live session's commands and terminal-only names serve its folder without a probe", async () => {
  const { manager, processes } = setup({ commands: [command('exit'), command('review')] });
  await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  (processes[0] as FakeProcess).emit({ type: 'system', subtype: 'init', terminal_slash_commands: ['exit'] });
  await Bun.sleep(0);

  expect((await manager.commands(DIR)).map((c) => c.name)).toEqual(['review']);
  expect(processes).toHaveLength(1);
  await manager.closeAll();
});

test('a failed usage read is reported as unavailable and cached, so concurrent and later polls start one probe', async () => {
  const { manager, processes } = setup();
  // The fake process has no usage method, so the read throws like a CLI that does not answer it.
  const [first, second] = await Promise.all([manager.usage(), manager.usage()]);
  expect(first).toBe(second);
  expect(first.available).toBe(false);
  expect(first.error).toBeString();
  await manager.usage();
  expect(processes).toHaveLength(1);
});

test('claudeUsageResponse keeps only windows with a utilization and reports API-key accounts as unavailable', () => {
  const window = (utilization: number | null, resets_at: string | null) => ({ utilization, resets_at });
  const usage = {
    subscription_type: 'max',
    rate_limits_available: true,
    rate_limits: {
      five_hour: window(17, '2026-01-01T05:00:00Z'),
      seven_day: window(49, null),
      seven_day_opus: null,
      seven_day_sonnet: window(null, null),
      model_scoped: [{ display_name: 'Fable', ...window(3, 'not a date') }],
    },
  } as unknown as Parameters<typeof claudeUsageResponse>[0];
  expect(claudeUsageResponse(usage, 1).windows).toEqual([
    { label: '5 hours', usedPercent: 17, resetsAt: Date.parse('2026-01-01T05:00:00Z') },
    { label: 'Weekly', usedPercent: 49, resetsAt: null },
    { label: 'Weekly (Fable)', usedPercent: 3, resetsAt: null },
  ]);
  const apiKey = { ...usage, subscription_type: null, rate_limits_available: false };
  expect(claudeUsageResponse(apiKey, 1)).toEqual({
    available: false,
    plan: null,
    windows: [],
    checkedAt: 1,
    error: null,
  });
});

test('usage history keeps a read only when a percent moved and drops reads older than five weeks', () => {
  const db = openDb(':memory:');
  const DAY = 24 * 60 * 60_000;
  const read = (checkedAt: number, fiveHourPercent: number, weeklyPercent: number) => ({
    checkedAt,
    fiveHourPercent,
    fiveHourResetsAt: null,
    weeklyPercent,
    weeklyResetsAt: null,
  });
  recordClaudeUsageSample(db, read(0, 10, 40));
  recordClaudeUsageSample(db, read(1, 10, 40));
  recordClaudeUsageSample(db, read(2, 12, 40));
  expect(listClaudeUsageSamples(db).map((s) => s.checkedAt)).toEqual([0, 2]);
  recordClaudeUsageSample(db, read(40 * DAY, 0, 41));
  expect(listClaudeUsageSamples(db).map((s) => s.checkedAt)).toEqual([40 * DAY]);
});

test('claudeUsageSample takes the 5-hour and weekly windows and records nothing for an API-key account', () => {
  const usage = {
    subscription_type: 'max',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 17, resets_at: '2026-01-01T05:00:00Z' },
      seven_day: { utilization: 49, resets_at: null },
    },
  } as unknown as Parameters<typeof claudeUsageSample>[0];
  expect(claudeUsageSample(usage, 1)).toEqual({
    checkedAt: 1,
    fiveHourPercent: 17,
    fiveHourResetsAt: Date.parse('2026-01-01T05:00:00Z'),
    weeklyPercent: 49,
    weeklyResetsAt: null,
  });
  expect(claudeUsageSample({ ...usage, rate_limits_available: false }, 1)).toBeNull();
});

test('a turn cut off by a stop is reported when the session is reopened after a restart', async () => {
  const { db, manager, store } = setup();
  const live = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  live.send('long task', []);
  store.transcript = [userTurn('u-1', 'long task')];
  store.lastModified = 100;
  await manager.closeAll();
  expect(getWebSession(db, SID)?.turnOpen).toBe(true);

  const restarted = setup({ db });
  restarted.store.transcript = store.transcript;
  restarted.store.lastModified = 100;
  const log = await restarted.manager.open(DIR, SID);
  const errors = log
    .since(0)
    .flatMap((event) =>
      event.type === 'sdk' && event.message.type === 'result' && event.message.is_error ? [event.message] : [],
    );
  expect(errors).toHaveLength(1);
});

test('a result clears the open turn, so a reopened session reports no cut', async () => {
  const { db, manager, processes } = setup();
  const live = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  live.send('short task', []);
  processes[0]?.emit({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
  await delivered();
  expect(getWebSession(db, SID)?.turnOpen).toBe(false);
  await manager.closeAll();
  expect(getWebSession(db, SID)?.turnOpen).toBe(false);
});

test('a rate-limit event from a live session moves the cached window, converting fraction and seconds', async () => {
  const usage = {
    subscription_type: 'max',
    rate_limits_available: true,
    rate_limits: { five_hour: { utilization: 10, resets_at: '2026-01-01T00:00:00Z' }, seven_day: null },
  };
  const { manager, processes } = setup({ usage });
  expect((await manager.usage()).windows).toEqual([
    { label: '5 hours', usedPercent: 10, resetsAt: Date.parse('2026-01-01T00:00:00Z') },
  ]);
  await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  processes[1]?.emit({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed_warning',
      rateLimitType: 'five_hour',
      utilization: 0.42,
      resetsAt: 1_800_000_000,
    },
  });
  await delivered();

  expect((await manager.usage()).windows).toEqual([{ label: '5 hours', usedPercent: 42, resetsAt: 1_800_000_000_000 }]);
  await manager.closeAll();
});

// The sidebar's running and needs-input marks refresh only on these events, not on a timer.
test('the manager emits sessions_changed when a permission request opens and settles, and when the process exits', async () => {
  const { manager, processes } = setup();
  const live = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  const proc = processes[0] as FakeProcess;
  const dirs: string[] = [];
  manager.changes.on(SESSIONS_CHANGED, (dir: string) => dirs.push(dir));

  const canUseTool = proc.options.canUseTool as CanUseTool;
  const answer = canUseTool(
    'Bash',
    { command: 'ls' },
    { signal: new AbortController().signal, toolUseID: 'toolu_1', requestId: 'req_1' },
  );
  expect(dirs).toEqual([DIR]);
  const requestId = live.log
    .since(0)
    .flatMap((event) => (event.type === 'request' ? [event.request.requestId] : []))[0];
  live.resolveRequest(requestId ?? '', { decision: 'allow' });
  await answer;
  expect(dirs).toEqual([DIR, DIR]);

  proc.emit({ type: 'stream_event', event: { type: 'content_block_delta' } });
  await delivered();
  expect(dirs.length).toBe(2);

  proc.exit();
  await live.closed;
  expect(manager.live(SID)).toBeNull();
  expect(dirs.length).toBe(3);
  await manager.closeAll();
});

test('activityIn reports a session waiting on the user over one mid-turn in the same dir', async () => {
  const { manager, processes } = setup();
  const running = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  await manager.ensureLive(DIR, '33333333-3333-4333-8333-333333333333', { create: { permissionMode: 'default' } });
  expect(manager.activityIn(DIR)).toBeUndefined();

  running.send('work', []);
  expect(manager.activityIn(DIR)).toBe('running');
  expect(manager.activityIn('/elsewhere')).toBeUndefined();

  processes[1]?.emit({ type: 'system', subtype: 'session_state_changed', state: 'requires_action' });
  await delivered();
  expect(manager.activityIn(DIR)).toBe('requires_action');
  await manager.closeAll();
});

test('a session compacted while live replays from the compaction with what is still in play', async () => {
  const { manager, processes } = setup();
  const live = await manager.ensureLive(DIR, SID, { create: { permissionMode: 'default' } });
  const proc = processes[0];
  if (!proc) throw new Error('no process');
  const seen: number[] = [];
  live.log.subscribe((event) => seen.push(event.seq));
  const say = (uuid: string, block: Record<string, unknown>, fields: Record<string, unknown> = {}) =>
    proc.emit({
      type: 'assistant',
      uuid,
      parent_tool_use_id: null,
      message: { id: `msg_${uuid}`, content: [block] },
      ...fields,
    });
  const text = (value: string) => ({ type: 'text', text: value });
  const task = (id: string, subtype: string, fields: Record<string, unknown>) =>
    proc.emit({ type: 'system', subtype, task_id: id, ...fields });

  const asked = live.send('first question', []);
  proc.emit({ type: 'system', subtype: 'init', model: 'claude-test', permissionMode: 'plan' });
  say('a-early', text('early answer'), { user_message_uuids: [asked] });
  say('a-agents', { type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: {} });
  task('t-done', 'task_started', { tool_use_id: 'toolu_done', description: 'done' });
  task('t-live', 'task_started', { tool_use_id: 'toolu_bg', description: 'live' });
  proc.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't-live' }] });
  say('sub-1', text('subagent row'), { parent_tool_use_id: 'toolu_bg' });
  say('a-kept', text('kept answer'));
  proc.emit({ type: 'result', subtype: 'success', is_error: false, user_message_uuids: [asked] });
  await delivered();
  const canUseTool = proc.options.canUseTool as CanUseTool;
  const open = canUseTool('Bash', { command: 'ls' }, {
    signal: new AbortController().signal,
    toolUseID: 'toolu_sub',
  } as Parameters<CanUseTool>[2]);
  const compact = live.send('/compact', []);
  // Queued while the compaction runs: the stored transcript has it only after the boundary.
  const queued = live.send('asked meanwhile', []);
  proc.emit({
    type: 'system',
    subtype: 'init',
    model: 'claude-test',
    permissionMode: 'plan',
    user_message_uuids: [compact],
  });
  proc.emit({
    type: 'system',
    subtype: 'compact_boundary',
    uuid: 'boundary-1',
    compact_metadata: { trigger: 'manual', pre_tokens: 9, preserved_messages: { anchor_uuid: 's', uuids: ['a-kept'] } },
  });
  await delivered();
  const boundarySeq = live.log.lastSeq;
  say('a-later', text('later answer'), { user_message_uuids: [queued] });
  await delivered();

  const replay = live.log.since(0);
  const state = reduceSessionBatch(initialSessionState, replay);
  expect(state.items.map((item) => item.id)).toEqual(['boundary-1', 'a-kept:0', compact, queued, 'a-later:0']);
  expect(state.model).toBe('claude-test');
  expect(state.permissionMode).toBe('plan');
  expect(state.requests.length).toBe(1);
  expect(Object.keys(state.taskRuns)).toEqual(['t-live']);
  expect(state.tasks.map((entry) => entry.taskId)).toEqual(['t-live']);

  // A viewer that saw the boundary continues after it; one that dropped before it would miss what the log let go of.
  expect(seen.at(-2)).toBe(boundarySeq);
  const abort = new AbortController();
  const firstChunk = async (seq: number) => {
    const reader = eventStream(live.log, `${live.log.epoch}:${seq}`, abort.signal).body?.getReader();
    return new TextDecoder().decode((await reader?.read())?.value);
  };
  expect(await firstChunk(boundarySeq)).not.toContain('"type":"reset"');
  expect(await firstChunk(boundarySeq)).not.toContain('boundary-1');
  expect(await firstChunk(boundarySeq - 1)).toContain('"type":"reset"');

  proc.emit({
    type: 'system',
    subtype: 'compact_boundary',
    uuid: 'boundary-2',
    compact_metadata: { trigger: 'auto', pre_tokens: 9, preserved_messages: { anchor_uuid: 's', uuids: ['a-later'] } },
  });
  await delivered();
  const again = reduceSessionBatch(initialSessionState, live.log.since(0)).items.map((item) => item.id);
  // `/compact` never got its `result` here, so it still counts as waiting.
  expect(again).toEqual(['boundary-2', compact, 'a-later:0']);
  expect(await firstChunk(boundarySeq)).toContain('"type":"reset"');
  abort.abort();
  await manager.closeAll();
  await open;
});

test('a deploy script run that ends in an API error fails with its text instead of returning a script', async () => {
  const { manager, processes } = setup();
  const run = manager.generateDeployScript({
    projectPath: DIR,
    cwd: '/target',
    prompt: 'write it',
    abort: new AbortController(),
  });
  processes[0]?.emit({
    type: 'result',
    subtype: 'success',
    is_error: true,
    result: 'API Error: overloaded',
    structured_output: { script: 'true' },
  });
  await expect(run).rejects.toThrow('API Error: overloaded');
});
