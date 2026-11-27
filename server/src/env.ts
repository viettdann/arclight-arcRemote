import { join, resolve } from 'node:path';

type Env = Record<string, string | undefined>;

export interface ServerEnv {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  /** Output of the release build; undefined makes the release routes answer 404. */
  releasesDir?: string;
  /** Origin only, no trailing slash. */
  publicUrl: string;
}

export function loadServerEnv(env: Env = process.env): ServerEnv {
  const publicUrl = parsePublicUrl(required(env, 'APP_PUBLIC_URL'));
  const dataDir = resolve(optional(env, 'SERVER_DATA_DIR') ?? './data');
  const releasesDir = optional(env, 'ARCREMOTE_RELEASES_DIR');
  return {
    host: optional(env, 'SERVER_HOST') ?? '127.0.0.1',
    port: parsePort(optional(env, 'SERVER_PORT')),
    dataDir,
    dbPath: join(dataDir, 'server.db'),
    releasesDir: releasesDir === undefined ? undefined : resolve(releasesDir),
    publicUrl,
  };
}

function optional(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v === undefined || v === '' ? undefined : v;
}

function required(env: Env, name: string): string {
  const v = optional(env, name);
  if (v === undefined) throw new Error(`server-env: ${name} is required`);
  return v;
}

function parsePublicUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('server-env: APP_PUBLIC_URL must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('server-env: APP_PUBLIC_URL must be an http: or https: URL');
  if (url.username !== '' || url.password !== '')
    throw new Error('server-env: APP_PUBLIC_URL must not contain credentials');
  if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) {
    throw new Error('server-env: APP_PUBLIC_URL must not contain a query or fragment');
  }
  if (url.pathname !== '/') throw new Error('server-env: APP_PUBLIC_URL must not have a path');
  return url.origin;
}

function parsePort(value: string | undefined): number {
  if (value === undefined) return 3000;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535)
    throw new Error('server-env: SERVER_PORT must be an integer from 1 to 65535');
  return port;
}
