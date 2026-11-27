import type { Database } from 'bun:sqlite';
import { API_KEY_RE } from '@arcremote/shared/tunnel';
import { claimMachine, findApiKeyByToken } from '../db';
import type { TunnelAuthorize } from './registry';

export function authorizeTunnel(db: Database): TunnelAuthorize {
  return async ({ key, machineId, machineName }) => {
    if (!API_KEY_RE.test(key)) return { ok: false, status: 401 };
    // One transaction, so a key deleted meanwhile cannot leave a machine row behind.
    return db.transaction((): { ok: true } | { ok: false; status: 401 | 403 } => {
      const apiKey = findApiKeyByToken(db, key);
      if (!apiKey) return { ok: false, status: 401 };
      if (!claimMachine(db, machineId, apiKey.id, machineName)) return { ok: false, status: 403 };
      return { ok: true };
    })();
  };
}
