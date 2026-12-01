import { expect, test } from 'bun:test';
import { CLAUDE_OWNER_ENV, claudeChildEnv } from '../src/child-env';

test('Claude Code never inherits the server key or other arcremote settings', () => {
  process.env.ARCREMOTE_SERVER_KEY = 'arc-rmt-secret';
  try {
    const env = claudeChildEnv('m/s', { CLAUDE_AGENT_SDK_CLIENT_APP: 'arcremote/test' });
    expect(Object.keys(env).filter((key) => key.startsWith('ARCREMOTE_') && key !== CLAUDE_OWNER_ENV)).toEqual([]);
    expect(env[CLAUDE_OWNER_ENV]).toBe('m/s');
    expect(env.PATH).toBe(process.env.PATH);
  } finally {
    delete process.env.ARCREMOTE_SERVER_KEY;
  }
});
