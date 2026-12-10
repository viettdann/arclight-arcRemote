import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { openDb } from '../src/db';
import { LiveSession } from '../src/session/live-session';
import { SessionLog } from '../src/session/session-log';

const dirs: string[] = [];

afterEach(() => {
  delete process.env.CLOSE_TEST_MARKER;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A stand-in CLI: it answers `initialize`, asks one question, and writes down whether a signal or the end of stdin stopped it.
const FAKE_CLI = `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
const marker = process.env.CLOSE_TEST_MARKER;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.on('SIGTERM', () => { appendFileSync(marker, 'TERM\\n'); process.exit(143); });
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    const message = line.trim() ? JSON.parse(line) : null;
    if (message?.type !== 'control_request' || message.request.subtype !== 'initialize') continue;
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [], models: [], agents: [], account: {}, output_style: 'default', available_output_styles: [] } } });
    send({ type: 'control_request', request_id: 'ask-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [] }, tool_use_id: 'toolu_ask' } });
  }
});
process.stdin.on('end', () => { appendFileSync(marker, 'EOF\\n'); process.exit(0); });
`;

test('closing a session while a question waits stops the CLI by signal, so it does not record the question as refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arcremote-close-'));
  dirs.push(dir);
  const cli = join(dir, 'claude');
  const marker = join(dir, 'marker');
  writeFileSync(cli, FAKE_CLI);
  chmodSync(cli, 0o755);
  writeFileSync(marker, '');
  process.env.CLOSE_TEST_MARKER = marker;
  const live = new LiveSession({
    db: openDb(':memory:'),
    sessionId: '33333333-3333-4333-8333-333333333333',
    machineId: 'test-machine',
    dir,
    log: new SessionLog(),
    start: 'create',
    permissionMode: 'default',
    claudeBin: cli,
    clientApp: 'arcremote/test',
    query,
  });
  for (let i = 0; i < 100 && !live.hasPendingRequest; i++) await Bun.sleep(50);
  expect(live.hasPendingRequest).toBe(true);

  await live.close();
  expect(readFileSync(marker, 'utf8').split('\n')[0]).toBe('TERM');
});
