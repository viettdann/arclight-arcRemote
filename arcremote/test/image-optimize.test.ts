import { expect, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import { fitToModel, optimizeImage } from '../src/image-optimize';

const MAX_EDGE = 2576;
const MAX_TOKENS = 4784;

function tokens(width: number, height: number): number {
  return Math.ceil(width / 28) * Math.ceil(height / 28);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, Bun.hash.crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function u32(...values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((value, i) => {
    view.setUint32(i * 4, value);
  });
  return out;
}

// An 8-bit RGB gradient stored uncompressed, so a WebP re-encode is certain to be smaller than the PNG.
function png(width: number, height: number, animated: boolean): Uint8Array {
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = x % 256;
      raw[row + 2 + x * 3] = (y * 6) % 256;
      raw[row + 3 + x * 3] = 128;
    }
  }
  const parts = [
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', Uint8Array.of(...u32(width, height), 8, 2, 0, 0, 0)),
  ];
  if (animated) {
    parts.push(chunk('acTL', u32(1, 0)));
    parts.push(chunk('fcTL', Uint8Array.of(...u32(0, width, height, 0, 0), 0, 1, 0, 10, 0, 0)));
  }
  parts.push(chunk('IDAT', deflateSync(raw, { level: 0 })), chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}

test('fitToModel stays within 2576 px and 4784 visual tokens for sizes up to 8000x8000', () => {
  const sizes = new Set([1, 2, 27, 28, 29, 2575, 2576, 2577, 4784, 7999, 8000]);
  for (let n = 1; n <= 8000; n += 97) sizes.add(n);
  const violations: string[] = [];
  for (const width of sizes) {
    for (const height of sizes) {
      const fit = fitToModel(width, height);
      const fits = Math.max(width, height) <= MAX_EDGE && tokens(width, height) <= MAX_TOKENS;
      const ok =
        Number.isInteger(fit.width) &&
        Number.isInteger(fit.height) &&
        fit.width >= 1 &&
        fit.height >= 1 &&
        Math.max(fit.width, fit.height) <= MAX_EDGE &&
        tokens(fit.width, fit.height) <= MAX_TOKENS &&
        fit.width <= width &&
        fit.height <= height &&
        // Flooring each side moves the cross product by less than one unit of the longer input edge.
        Math.abs(fit.width * height - fit.height * width) < Math.max(width, height) &&
        (!fits || (fit.width === width && fit.height === height));
      if (!ok) violations.push(`${width}x${height} -> ${fit.width}x${fit.height}`);
    }
  }
  expect(violations).toEqual([]);
});

test('an animated PNG is returned unchanged', async () => {
  const animated = png(2600, 40, true);
  const result = await optimizeImage(animated, 'image/png');
  expect(result.mediaType).toBe('image/png');
  expect(result.bytes).toBe(animated);

  // The same picture without the animation chunks is resized and re-encoded, so the pass-through above is the animation check.
  const still = await optimizeImage(png(2600, 40, false), 'image/png');
  expect(still.mediaType).toBe('image/webp');
});

test('an oversized image is downscaled even when its re-encode is larger than the upload', async () => {
  // A periodic high-frequency pattern deflates to almost nothing but is costly for WebP, so the resized output outweighs the PNG.
  const width = 2800;
  const height = 60;
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let i = 0; i < raw.length; i++) raw[i] = i % (1 + width * 3) === 0 ? 0 : (i * 7) % 256;
  const upload = Buffer.concat([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', Uint8Array.of(...u32(width, height), 8, 2, 0, 0, 0)),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', new Uint8Array(0)),
  ]);

  const result = await optimizeImage(new Uint8Array(upload), 'image/png');
  expect(result.bytes.length).toBeGreaterThan(upload.length);
  const meta = await new Bun.Image(result.bytes).metadata();
  expect(Math.max(meta.width, meta.height)).toBeLessThanOrEqual(MAX_EDGE);
});
