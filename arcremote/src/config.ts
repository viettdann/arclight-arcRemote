import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { API_KEY_RE, MACHINE_ID_RE, MACHINE_NAME_MAX } from '@arcremote/shared/tunnel';

export type Env = Readonly<Record<string, string | undefined>>;

export interface ArcremoteConfig {
  /** Origin of the server, without a trailing slash. */
  readonly serverUrl: string;
  readonly serverKey: string;
  /** The configured `ARCREMOTE_ID`; `getOrCreateMachineId` supplies the stored or random one. */
  readonly machineId: string | undefined;
  readonly name: string | undefined;
  /** Always absolute. */
  readonly dataDir: string;
  readonly dbPath: string;
  readonly pidPath: string;
  /** Absolute path to an existing Claude Code CLI; unset means the downloaded or SDK-bundled one. */
  readonly claudeBin: string | undefined;
  /** True under the installer's systemd/launchd service, which restarts the process after an update. */
  readonly supervised: boolean;
}

function invalid(reason: string): Error {
  return new Error(`arcremote-config: ${reason}`);
}

export const ARCREMOTE_DB_FILE = 'arcremote.db';

/** The data directory alone, readable without a valid server URL or key. */
export function arcremoteDataDir(env: Env = process.env): string {
  const explicit = nonEmpty(env.ARCREMOTE_DATA_DIR);
  return explicit !== undefined ? resolve(explicit) : join(nonEmpty(env.HOME) ?? homedir(), '.arcremote', 'data');
}

export function loadConfig(env: Env = process.env): ArcremoteConfig {
  const serverUrl = parseServerUrl(nonEmpty(env.ARCREMOTE_SERVER_URL));
  const serverKey = nonEmpty(env.ARCREMOTE_SERVER_KEY);
  if (serverKey === undefined) throw invalid('ARCREMOTE_SERVER_KEY is required');
  if (!API_KEY_RE.test(serverKey)) {
    throw invalid(`ARCREMOTE_SERVER_KEY must match ${API_KEY_RE} (an API key created in the web app)`);
  }
  const machineId = nonEmpty(env.ARCREMOTE_ID);
  if (machineId !== undefined && !MACHINE_ID_RE.test(machineId)) {
    throw invalid(`ARCREMOTE_ID must match ${MACHINE_ID_RE}, got "${machineId}"`);
  }
  const name = nonEmpty(env.ARCREMOTE_NAME);
  if (name !== undefined && name.length > MACHINE_NAME_MAX) {
    throw invalid(`ARCREMOTE_NAME must be at most ${MACHINE_NAME_MAX} characters, got ${name.length}`);
  }
  const claudeBin = nonEmpty(env.ARCREMOTE_CLAUDE_BIN);
  if (claudeBin !== undefined && !(isAbsolute(claudeBin) && existsSync(claudeBin))) {
    throw invalid(`ARCREMOTE_CLAUDE_BIN must be an absolute path to an existing file, got "${claudeBin}"`);
  }

  const dataDir = arcremoteDataDir(env);

  return {
    serverUrl,
    serverKey,
    machineId,
    name,
    dataDir,
    dbPath: join(dataDir, ARCREMOTE_DB_FILE),
    pidPath: join(dataDir, 'arcremote.pid'),
    claudeBin,
    supervised: env.ARCREMOTE_SUPERVISED === '1',
  };
}

// install.sh setup can write an empty `ARCREMOTE_ID=`, so an empty value means unset.
function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v.trim() === '' ? undefined : v.trim();
}

function parseServerUrl(raw: string | undefined): string {
  if (raw === undefined) throw invalid('ARCREMOTE_SERVER_URL is required');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid(`ARCREMOTE_SERVER_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalid(`ARCREMOTE_SERVER_URL must be an http: or https: URL: ${raw}`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw invalid('ARCREMOTE_SERVER_URL must not contain credentials, a query or a fragment');
  }
  if (url.pathname.replace(/\/+$/, '') !== '') {
    throw invalid(`ARCREMOTE_SERVER_URL must be an origin without a path: ${raw}`);
  }
  return url.origin;
}
