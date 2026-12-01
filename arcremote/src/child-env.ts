/** Set on every Claude Code process to `<machine id>/<session id or probe>`; its tools inherit it, so a sweep finds what a session left behind. */
export const CLAUDE_OWNER_ENV = 'ARCREMOTE_CLAUDE_OWNER';

/** The environment for Claude Code: arcremote's own `ARCREMOTE_*` settings, the server key among them, never reach it or its tools. */
export function claudeChildEnv(owner: string, extra: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('ARCREMOTE_')) env[key] = value;
  }
  return { ...env, ...extra, [CLAUDE_OWNER_ENV]: owner };
}

export function claudeOwner(machineId: string, sessionId: string | 'probe'): string {
  return `${machineId}/${sessionId}`;
}
