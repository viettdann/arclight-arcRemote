import { IMAGE_MEDIA_TYPES } from '@arcremote/shared/api';
import type { LogEvent } from '@arcremote/shared/events';

type Loose = Record<string, unknown>;

export interface StoredImage {
  mediaType: string;
  data: string;
}

function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null;
}

// Only the types the image route may serve: any other stays inline, so a tool cannot have the app's origin serve a document.
function storedImage(block: Loose): StoredImage | null {
  if (block.type !== 'image' || !isObject(block.source) || block.source.type !== 'base64') return null;
  const { media_type: mediaType, data } = block.source;
  if (typeof data !== 'string' || typeof mediaType !== 'string') return null;
  return (IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType) ? { mediaType, data } : null;
}

// Visits images in document order, tool results included; that order numbers them in both the refs and the lookup.
function mapImages(content: unknown, map: (image: StoredImage) => Loose | null): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((block: unknown) => {
    if (!isObject(block)) return block;
    if (block.type === 'tool_result') return { ...block, content: mapImages(block.content, map) };
    const image = storedImage(block);
    const source = image === null ? null : map(image);
    return source === null ? block : { ...block, source };
  });
}

/** The message with each inline image replaced by a `ref` source, and `tool_use_result` cut to the patch the viewer reads. */
export function withImageRefs<T>(message: T): T {
  const loose = message as Loose;
  if (loose.type !== 'user' || typeof loose.uuid !== 'string' || !isObject(loose.message)) return message;
  let index = 0;
  const content = mapImages(loose.message.content, () => ({ type: 'ref', message: loose.uuid, index: index++ }));
  const result = loose.tool_use_result;
  return {
    ...loose,
    message: { ...loose.message, content },
    ...(isObject(result) ? { tool_use_result: { structuredPatch: result.structuredPatch } } : {}),
  } as T;
}

export function eventWithImageRefs(event: LogEvent): LogEvent {
  if (event.type === 'history') return { ...event, message: withImageRefs(event.message) };
  if (event.type === 'sdk') return { ...event, message: withImageRefs(event.message) };
  return event;
}

/** The image a `ref` source with this index stands for. */
export function imageAt(message: unknown, index: number): StoredImage | null {
  if (!isObject(message) || !isObject(message.message)) return null;
  const images: StoredImage[] = [];
  mapImages(message.message.content, (image) => {
    images.push(image);
    return null;
  });
  return images[index] ?? null;
}
