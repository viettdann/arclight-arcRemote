export interface ZipEntry {
  /** POSIX path inside the archive, without a trailing slash. */
  name: string;
  dir: boolean;
  mtime: Date;
  /** `st_mode`, type bits included, so an extractor restores permissions. */
  mode: number;
}

/** A file's bytes, or null to leave it out because it vanished or moved out of reach since the walk. */
export type ZipOpen = (entry: ZipEntry) => Promise<ReadableStream<Uint8Array> | null>;

const LOCAL_HEADER = 0x04034b50;
const DATA_DESCRIPTOR = 0x08074b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIR = 0x06054b50;
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const VERSION_NEEDED = 20;
// Host 3 (Unix) in the high byte, so extractors read the mode from the external attributes.
const VERSION_MADE_BY = (3 << 8) | VERSION_NEEDED;
const ZIP32_MAX = 0xffffffff;
const ENTRIES_MAX = 0xffff;
const MSDOS_DIR = 0x10;

const encoder = new TextEncoder();

function dosDateTime(when: Date): { time: number; date: number } {
  const year = when.getFullYear();
  if (year < 1980) return { time: 0, date: (1 << 5) | 1 };
  const clamped = year > 2107 ? new Date(2107, 11, 31, 23, 59, 58) : when;
  return {
    time: (clamped.getHours() << 11) | (clamped.getMinutes() << 5) | (clamped.getSeconds() >> 1),
    date: ((clamped.getFullYear() - 1980) << 9) | ((clamped.getMonth() + 1) << 5) | clamped.getDate(),
  };
}

interface Written {
  name: Uint8Array;
  dir: boolean;
  mode: number;
  time: number;
  date: number;
  crc: number;
  compressed: number;
  size: number;
  offset: number;
}

function localHeader(entry: Written): Uint8Array {
  const out = new Uint8Array(30 + entry.name.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, LOCAL_HEADER, true);
  view.setUint16(4, VERSION_NEEDED, true);
  view.setUint16(6, entry.dir ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DESCRIPTOR, true);
  view.setUint16(8, entry.dir ? METHOD_STORE : METHOD_DEFLATE, true);
  view.setUint16(10, entry.time, true);
  view.setUint16(12, entry.date, true);
  // CRC and sizes stay zero: a file's follow in its data descriptor, a folder has none.
  view.setUint16(26, entry.name.length, true);
  out.set(entry.name, 30);
  return out;
}

function dataDescriptor(entry: Written): Uint8Array {
  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  view.setUint32(0, DATA_DESCRIPTOR, true);
  view.setUint32(4, entry.crc, true);
  view.setUint32(8, entry.compressed, true);
  view.setUint32(12, entry.size, true);
  return out;
}

function centralHeader(entry: Written): Uint8Array {
  const out = new Uint8Array(46 + entry.name.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, CENTRAL_HEADER, true);
  view.setUint16(4, VERSION_MADE_BY, true);
  view.setUint16(6, VERSION_NEEDED, true);
  view.setUint16(8, entry.dir ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DESCRIPTOR, true);
  view.setUint16(10, entry.dir ? METHOD_STORE : METHOD_DEFLATE, true);
  view.setUint16(12, entry.time, true);
  view.setUint16(14, entry.date, true);
  view.setUint32(16, entry.crc, true);
  view.setUint32(20, entry.compressed, true);
  view.setUint32(24, entry.size, true);
  view.setUint16(28, entry.name.length, true);
  view.setUint32(38, (((entry.mode & 0xffff) << 16) | (entry.dir ? MSDOS_DIR : 0)) >>> 0, true);
  view.setUint32(42, entry.offset, true);
  out.set(entry.name, 46);
  return out;
}

function endOfCentralDir(count: number, size: number, offset: number): Uint8Array {
  const out = new Uint8Array(22);
  const view = new DataView(out.buffer);
  view.setUint32(0, END_OF_CENTRAL_DIR, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, size, true);
  view.setUint32(16, offset, true);
  return out;
}

function checkZip32(value: number): void {
  if (value > ZIP32_MAX) throw new Error('arcremote-zip: the archive passed 4 GiB while it was written');
}

async function* zipChunks(entries: Iterable<ZipEntry>, open: ZipOpen): AsyncGenerator<Uint8Array> {
  const written: Written[] = [];
  let offset = 0;
  for (const entry of entries) {
    const body = entry.dir ? null : await open(entry);
    if (!entry.dir && body === null) continue;
    if (written.length === ENTRIES_MAX) throw new Error(`arcremote-zip: more than ${ENTRIES_MAX} entries`);
    const record: Written = {
      name: encoder.encode(entry.dir ? `${entry.name}/` : entry.name),
      dir: entry.dir,
      mode: entry.mode,
      ...dosDateTime(entry.mtime),
      crc: 0,
      compressed: 0,
      size: 0,
      offset,
    };
    const header = localHeader(record);
    yield header;
    offset += header.length;
    if (body !== null) {
      const tapped = body.pipeThrough(
        new TransformStream<Uint8Array, ArrayBufferView | ArrayBuffer>({
          transform(chunk, controller) {
            record.crc = Bun.hash.crc32(chunk, record.crc);
            record.size += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }),
      );
      for await (const chunk of tapped.pipeThrough(new CompressionStream('deflate-raw'))) {
        record.compressed += chunk.byteLength;
        yield chunk;
      }
      checkZip32(record.size);
      checkZip32(record.compressed);
      const descriptor = dataDescriptor(record);
      yield descriptor;
      offset += record.compressed + descriptor.length;
    }
    checkZip32(offset);
    written.push(record);
  }
  let centralSize = 0;
  for (const record of written) {
    const header = centralHeader(record);
    centralSize += header.length;
    yield header;
  }
  checkZip32(offset + centralSize);
  yield endOfCentralDir(written.length, centralSize, offset);
}

/** A zip written as it is read: one file open at a time, each deflated, nothing held but the central directory. */
export function zipStream(entries: Iterable<ZipEntry>, open: ZipOpen): ReadableStream<Uint8Array> {
  const chunks = zipChunks(entries, open);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
}
