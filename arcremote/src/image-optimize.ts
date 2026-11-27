// Claude's high-resolution vision tier downscales anything beyond these, so sending more pixels buys nothing the model can see.
const MAX_EDGE = 2576;
const MAX_VISUAL_TOKENS = 4784;
const PATCH = 28;
const MAX_INPUT_PIXELS = 64_000_000;
const WEBP_QUALITY = 80;
const MIN_SAVING_RATIO = 0.9;

const OPTIMIZABLE = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface OptimizedImage {
  bytes: Uint8Array;
  mediaType: string;
}

function visualTokens(width: number, height: number): number {
  return Math.ceil(width / PATCH) * Math.ceil(height / PATCH);
}

export function fitToModel(width: number, height: number): { width: number; height: number } {
  let scale = Math.min(
    1,
    MAX_EDGE / Math.max(width, height),
    Math.sqrt((MAX_VISUAL_TOKENS * PATCH * PATCH) / (width * height)),
  );
  for (;;) {
    const w = Math.max(1, Math.floor(width * scale));
    const h = Math.max(1, Math.floor(height * scale));
    if (visualTokens(w, h) <= MAX_VISUAL_TOKENS) return { width: w, height: h };
    scale *= 0.995;
  }
}

function hasChunk(b: Uint8Array, tag: string, end: number): boolean {
  const t = [...tag].map((c) => c.charCodeAt(0));
  for (let i = 0; i + 4 <= Math.min(b.length, end); i++) {
    if (b[i] === t[0] && b[i + 1] === t[1] && b[i + 2] === t[2] && b[i + 3] === t[3]) return true;
  }
  return false;
}

// Bun.Image decodes only the first frame, so animations pass through untouched.
function isAnimated(b: Uint8Array, mediaType: string): boolean {
  if (mediaType === 'image/png') return hasChunk(b, 'acTL', 4096);
  if (mediaType === 'image/webp') return hasChunk(b, 'VP8X', 16) && ((b[20] ?? 0) & 0x02) !== 0;
  return false;
}

// Best effort: any decode or encode failure keeps the original bytes.
export async function optimizeImage(bytes: Uint8Array, mediaType: string): Promise<OptimizedImage> {
  const original = { bytes, mediaType };
  if (!OPTIMIZABLE.has(mediaType) || isAnimated(bytes, mediaType)) return original;
  try {
    const image = new Bun.Image(bytes, { maxPixels: MAX_INPUT_PIXELS });
    const { width, height } = await image.metadata();
    const target = fitToModel(width, height);
    const resized = target.width !== width || target.height !== height;
    if (resized) image.resize(target.width, target.height);
    const out = await image.webp({ quality: WEBP_QUALITY }).bytes();
    // A downscaled image is always sent: the size limit matters more than its byte count. Only a same-size re-encode has to earn its place.
    if (!resized && out.length >= bytes.length * MIN_SAVING_RATIO) return original;
    return { bytes: out, mediaType: 'image/webp' };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code !== 'string' || !code.startsWith('ERR_IMAGE_')) {
      console.warn(`arcremote: image optimization failed (${mediaType}); sending the original`, err);
    }
    return original;
  }
}
