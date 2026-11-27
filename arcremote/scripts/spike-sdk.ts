// Spike for the SDK assumptions in the design doc.
//   bun arcremote/scripts/spike-sdk.ts <dir>          session store functions
//   bun arcremote/scripts/spike-sdk.ts <dir> --turn   one turn with summarized thinking
import { resolve } from 'node:path';
import {
  deleteSession,
  forkSession,
  getSessionMessages,
  listSessions,
  query,
  type SessionMessage,
} from '@anthropic-ai/claude-agent-sdk';

const args = process.argv.slice(2);
const turn = args.includes('--turn');
const dirArg = args.find((a) => !a.startsWith('--'));
if (!dirArg) {
  console.error('usage: spike-sdk.ts <dir> [--turn]');
  process.exit(2);
}
const dir = resolve(dirArg);

type Block = { type?: string; thinking?: string };
type Inner = { id?: string; role?: string; content?: unknown };

function describe(messages: SessionMessage[]): string[] {
  return messages.map((m) => {
    const inner = (m.message ?? {}) as Inner;
    const content = inner.content;
    const blocks = Array.isArray(content)
      ? (content as Block[]).map((b) => b.type ?? '?').join(',')
      : typeof content === 'string'
        ? 'string'
        : '-';
    const keys = Object.keys(m).sort().join(',');
    const innerKeys = Object.keys(inner).sort().join(',');
    return `${m.type} keys=[${keys}] message=[${innerKeys}] blocks=[${blocks}] hasMessageId=${typeof inner.id === 'string'}`;
  });
}

// Consecutive assistant messages that share a message.id: how many blocks does each carry?
function blockShape(messages: SessionMessage[]): string {
  let multi = 0;
  let shared = 0;
  let prevId: string | undefined;
  for (const m of messages) {
    if (m.type !== 'assistant') {
      prevId = undefined;
      continue;
    }
    const inner = (m.message ?? {}) as Inner;
    if (Array.isArray(inner.content) && inner.content.length > 1) multi++;
    if (inner.id && inner.id === prevId) shared++;
    prevId = inner.id;
  }
  return `assistant messages with >1 block: ${multi}; consecutive messages sharing message.id: ${shared}`;
}

async function runStore(): Promise<void> {
  const sessions = await listSessions({ dir });
  console.log(`sessions: ${sessions.length}`);
  const first = sessions[0];
  if (!first) {
    console.log('no session in this directory; run with --turn first');
    return;
  }
  console.log(`session keys: [${Object.keys(first).sort().join(',')}]`);
  const messages = await getSessionMessages(first.sessionId, { dir, includeSystemMessages: true });
  console.log(`messages: ${messages.length}`);
  for (const line of describe(messages)) console.log(`  ${line}`);
  console.log(blockShape(messages));

  const fork = await forkSession(first.sessionId, { dir });
  console.log(`fork keys: [${Object.keys(fork).sort().join(',')}] differs=${fork.sessionId !== first.sessionId}`);
  const forked = await getSessionMessages(fork.sessionId, { dir, includeSystemMessages: true });
  console.log(`fork messages: ${forked.length}`);
  await deleteSession(fork.sessionId, { dir });
  const after = await listSessions({ dir });
  console.log(`sessions after deleting the fork: ${after.length}`);
}

async function runTurn(): Promise<void> {
  let deltaLen = 0;
  let finalLen = -1;
  const seen: string[] = [];
  const q = query({
    prompt:
      'Think hard before answering. Find the smallest positive integer n such that n! ends in exactly 1000 trailing zeros in base 12, or prove that no such n exists. Show the final answer in one line.',
    options: {
      cwd: dir,
      includePartialMessages: true,
      thinking: { type: 'adaptive', display: 'summarized' },
      allowedTools: [],
      maxTurns: 1,
    },
  });
  for await (const msg of q) {
    if (msg.type === 'stream_event') {
      const ev = msg.event;
      if (ev.type === 'content_block_delta' && ev.delta.type === 'thinking_delta') deltaLen += ev.delta.thinking.length;
    } else if (msg.type === 'assistant') {
      for (const block of msg.message.content) {
        seen.push(block.type);
        if (block.type === 'thinking') finalLen = block.thinking.length;
      }
    } else if (msg.type === 'result') {
      console.log(`result: ${msg.subtype}`);
    }
  }
  console.log(`assistant blocks: [${seen.join(',')}]`);
  console.log(`final thinking block length: ${finalLen}`);
  console.log(`summed thinking_delta length: ${deltaLen}`);
}

await (turn ? runTurn() : runStore());
