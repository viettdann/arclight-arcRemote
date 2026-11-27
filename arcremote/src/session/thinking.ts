import type { SDKAssistantMessage, SDKPartialAssistantMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ThinkingSummary } from '../db';

const MAIN = 'main';

function scopeOf(parent: string | null | undefined): string {
  return parent ?? MAIN;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isEmptyThinking(block: unknown): block is Record<string, unknown> {
  return isObject(block) && block.type === 'thinking' && (block.thinking === '' || block.thinking === undefined);
}

// One API message arrives as consecutive `assistant` messages of a scope sharing `message.id`; this numbers their blocks.
class BlockPositions {
  private readonly current = new Map<string, { messageId: string; blocks: number }>();

  /** Returns the position of the first of `count` blocks and counts them as delivered. */
  advance(scope: string, messageId: string, count: number): number {
    const entry = this.current.get(scope);
    const start = entry?.messageId === messageId ? entry.blocks : 0;
    this.current.set(scope, { messageId, blocks: start + count });
    return start;
  }
}

export class ThinkingTracker {
  // Per scope: the API message now streaming and the thinking text its deltas carried, by block index.
  private readonly streaming = new Map<string, { messageId: string; blocks: Map<number, string> }>();
  private readonly positions = new BlockPositions();

  onStreamEvent(msg: SDKPartialAssistantMessage): void {
    const scope = scopeOf(msg.parent_tool_use_id);
    const event = msg.event;
    if (event.type === 'message_start') {
      const messageId = event.message.id;
      if (this.streaming.get(scope)?.messageId !== messageId) {
        this.streaming.set(scope, { messageId, blocks: new Map() });
      }
      return;
    }
    if (event.type !== 'content_block_delta' || event.delta.type !== 'thinking_delta') return;
    const current = this.streaming.get(scope);
    if (current === undefined) return;
    current.blocks.set(event.index, (current.blocks.get(event.index) ?? '') + event.delta.thinking);
  }

  /** Writes the accumulated text into a final thinking block that arrived empty; `summary` is set only when it did. */
  fill(msg: SDKAssistantMessage): { message: SDKAssistantMessage; summary?: ThinkingSummary } {
    const scope = scopeOf(msg.parent_tool_use_id);
    const messageId = msg.message.id;
    const content = Array.isArray(msg.message.content) ? msg.message.content : [];
    const start = this.positions.advance(scope, messageId, content.length);
    const current = this.streaming.get(scope);
    if (current === undefined || current.messageId !== messageId) return { message: msg };
    let summary: ThinkingSummary | undefined;
    const filled = content.map((block, offset) => {
      const blockIndex = start + offset;
      const text = current.blocks.get(blockIndex);
      current.blocks.delete(blockIndex);
      if (!text || !isEmptyThinking(block)) return block;
      // The SDK delivers one block per message, so one summary per call is all the return shape needs.
      summary ??= { messageId, blockIndex, text };
      return { ...block, thinking: text };
    });
    if (summary === undefined) return { message: msg };
    return { message: { ...msg, message: { ...msg.message, content: filled as typeof msg.message.content } }, summary };
  }
}

/** Writes stored main-thread summaries into the empty thinking blocks of a transcript read back from disk. */
export function overlayThinking(messages: SessionMessage[], summaries: ThinkingSummary[]): SessionMessage[] {
  if (summaries.length === 0) return messages;
  const byKey = new Map(summaries.map((s) => [`${s.messageId}:${s.blockIndex}`, s.text]));
  const positions = new BlockPositions();
  return messages.map((entry) => {
    const inner = entry.message;
    if (entry.type !== 'assistant' || !isObject(inner) || typeof inner.id !== 'string') return entry;
    const content = Array.isArray(inner.content) ? inner.content : [];
    const start = positions.advance(scopeOf(entry.parent_tool_use_id), inner.id, content.length);
    if (entry.parent_tool_use_id !== null && entry.parent_tool_use_id !== undefined) return entry;
    let changed = false;
    const filled = content.map((block, offset) => {
      const text = byKey.get(`${inner.id}:${start + offset}`);
      if (text === undefined || !isEmptyThinking(block)) return block;
      changed = true;
      return { ...block, thinking: text };
    });
    return changed ? { ...entry, message: { ...inner, content: filled } } : entry;
  });
}
