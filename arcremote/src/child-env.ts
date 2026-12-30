/** Set on every Claude Code process to `<machine id>/<session id or probe>`; its tools inherit it, so a sweep finds what a session left behind. */
export const CLAUDE_OWNER_ENV = 'ARCREMOTE_CLAUDE_OWNER';

/** The environment for anything arcremote runs for the user: its own `ARCREMOTE_*` settings, the server key among them, stay out. */
export function childEnv(): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ARCREMOTE_')));
}

export function claudeChildEnv(owner: string, extra: Record<string, string>): Record<string, string | undefined> {
  return { ...childEnv(), ...extra, [CLAUDE_OWNER_ENV]: owner };
}

export function claudeOwner(machineId: string, sessionId: string | 'probe'): string {
  return `${machineId}/${sessionId}`;
}
