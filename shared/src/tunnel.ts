import { z } from 'zod';

export const TUNNEL_PATH = '/arcremote/tunnel';
export const CHUNK_MAX = 65536;
/** The first arcremote that sends a response body only within the `window` of its `req`, topped up by `credit`; older ones log `credit` as malformed. */
export const TUNNEL_CREDIT_SINCE = '1.7.1';

export const CLOSE_REPLACED = 4000;
/** The machine or its key was deleted. */
export const CLOSE_REVOKED = 4001;
export const CLOSE_UNAUTHORIZED = 4401;
/** The machine ID belongs to another key. */
export const CLOSE_CLAIMED = 4403;

export const MACHINE_ID_HEADER = 'x-machine-id';
export const MACHINE_NAME_HEADER = 'x-machine-name';
export const MACHINE_NAME_MAX = 60;

/** Crockford-style base32 without i, l, o, u: no look-alike characters in IDs people read aloud. */
export const ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
export const MACHINE_ID_RE = /^[A-Za-z0-9._-]{6,64}$/;
export const API_KEY_RE = /^arc-rmt-[0-9a-hjkmnp-tv-z]{24}$/;

export function randomId(prefix: string, length: number, alphabet = ID_ALPHABET): string {
  // Only a divisor of 256 keeps `byte % alphabet.length` unbiased.
  if (alphabet.length === 0 || 256 % alphabet.length !== 0)
    throw new Error(`randomId: alphabet length ${alphabet.length} does not divide 256`);
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let id = prefix;
  for (const b of bytes) id += alphabet[b % alphabet.length];
  return id;
}

export function randomMachineId(): string {
  return randomId('arc-', 6);
}

export function tunnelUrl(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = url.pathname.replace(/\/+$/, '') + TUNNEL_PATH;
  url.search = '';
  url.hash = '';
  return url.toString();
}

const StreamId = z.number().int().min(0).max(0xffffffff);

export const TunnelControl = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('req'),
    id: StreamId,
    method: z.string(),
    path: z.string(),
    headers: z.array(z.tuple([z.string(), z.string()])),
    /** Response body bytes the machine may send before a `credit`; absent, or for an event stream, it sends freely. */
    window: z.number().int().positive().optional(),
  }),
  z.object({ t: z.literal('end'), id: StreamId }),
  z.object({ t: z.literal('cancel'), id: StreamId }),
  z.object({ t: z.literal('ping') }),
  z.object({
    t: z.literal('res'),
    id: StreamId,
    status: z.number().int(),
    headers: z.array(z.tuple([z.string(), z.string()])),
  }),
  z.object({ t: z.literal('error'), id: StreamId, message: z.string() }),
  z.object({ t: z.literal('pong') }),
  /** More response body bytes the machine may send, granted as the browser reads what it already has. */
  z.object({ t: z.literal('credit'), id: StreamId, bytes: z.number().int().positive() }),
]);
export type TunnelControl = z.infer<typeof TunnelControl>;

/** 4-byte big-endian `id` followed by `bytes`. */
export function encodeChunk(id: number, bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.byteLength);
  new DataView(out.buffer).setUint32(0, id, false);
  out.set(bytes, 4);
  return out;
}

export function decodeChunk(data: ArrayBuffer | Uint8Array): { id: number; bytes: Uint8Array } {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (view.byteLength < 4) throw new Error(`tunnel chunk too short: ${view.byteLength} bytes`);
  const id = new DataView(view.buffer, view.byteOffset, 4).getUint32(0, false);
  return { id, bytes: view.subarray(4) };
}
