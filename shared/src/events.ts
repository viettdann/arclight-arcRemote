import type { ModelInfo, SDKMessage, SessionMessage, SlashCommand } from '@anthropic-ai/claude-agent-sdk';

export type RequestOutcome = 'allow' | 'allow_always' | 'deny' | 'answered' | 'cancelled';

export interface PendingRequest {
  requestId: string;
  kind: 'approval' | 'question';
  toolUseID: string;
  toolName: string;
  input: Record<string, unknown>;
  title?: string;
  displayName?: string;
  description?: string;
  decisionReason?: string;
  defaultToNo?: boolean;
  canAlwaysAllow: boolean;
  agentID?: string;
}

/** An MCP server that did not connect: `pending` is one still connecting when arcremote stopped waiting. */
export interface McpServerFailure {
  name: string;
  status: 'failed' | 'pending';
  error: string | null;
}

export type LogEventBody =
  | { type: 'history'; message: SessionMessage }
  | { type: 'sdk'; message: SDKMessage }
  | { type: 'capabilities'; commands: SlashCommand[]; terminalCommands: string[]; models: ModelInfo[] }
  | { type: 'request'; request: PendingRequest }
  | { type: 'request_resolved'; requestId: string; outcome: RequestOutcome }
  | { type: 'mcp_failures'; servers: McpServerFailure[] }
  /** `earlierBefore` is the frame id of the first replayed event when the replay leaves out the ones before it. */
  | { type: 'reset'; earlierBefore?: string };

export type LogEvent = { seq: number } & LogEventBody;

/** `GET ROUTES.machine.historyBefore`: the transcript between a compaction and the one before it, which the event log leaves out. */
export interface HistoryBeforeResponse {
  messages: SessionMessage[];
}

/** `GET ROUTES.machine.earlierEvents`: every stored event before the one `reset.earlierBefore` names. */
export interface EarlierEventsResponse {
  events: LogEvent[];
}

/** The SSE frame id: `<epoch>:<seq>`. */
export function formatEventId(epoch: string, seq: number): string {
  return `${epoch}:${seq}`;
}

export function parseEventId(id: string): { epoch: string; seq: number } | null {
  const at = id.lastIndexOf(':');
  if (at <= 0) return null;
  const tail = id.slice(at + 1);
  if (!/^\d+$/.test(tail)) return null;
  const seq = Number(tail);
  if (!Number.isSafeInteger(seq)) return null;
  return { epoch: id.slice(0, at), seq };
}
