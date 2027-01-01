// Writes the small binary fixtures the landing tests need: PNG stills and WebM clips. Both are built
// from their published formats (PNG: RFC 2083; WebM: the Matroska EBML element layout), with
// invented content only.
import { deflateSync } from 'node:zlib';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, crc]);
}

/** A solid-colour RGB PNG; `padTo` adds a text chunk so the file reaches about that many bytes. */
export function png(
  width: number,
  height: number,
  rgb: [number, number, number] = [40, 90, 160],
  padTo = 0,
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
  ];
  const size = parts.reduce((sum, part) => sum + part.length, 0) + 12;
  if (padTo > size) parts.push(chunk('tEXt', Buffer.alloc(padTo - size - 12, 0x61)));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/** One EBML element with an 8-byte size field. */
function el(id: number, data: Buffer): Buffer {
  const idBytes = Buffer.from(
    id.toString(16).padStart(id > 0xffffff ? 8 : id > 0xffff ? 6 : id > 0xff ? 4 : 2, '0'),
    'hex',
  );
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(data.length) | (1n << 56n));
  return Buffer.concat([idBytes, size, data]);
}

const uint = (value: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value);
  return b;
};
const float64 = (value: number) => {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(value);
  return b;
};

export interface WebmOptions {
  docType?: string;
  /** The video codec; V_VP9 when undefined. */
  codec?: string;
  /** The audio tracks' codecs; one Opus track when undefined, none for []. */
  audio?: string[];
  /** The audio tracks' channels and sampling frequency; 1 and 48,000 when undefined. */
  channels?: number;
  sampleRate?: number;
  /** Duration written in the Info element, in milliseconds; omitted when undefined. */
  durationMs?: number;
  /** Timecode of the last block, in milliseconds. */
  lastBlockMs?: number;
  /** Writes no Cluster, so the file has no block timecodes. */
  noBlocks?: boolean;
  /** TimecodeScale in nanoseconds per tick; 1,000,000 when undefined. */
  timecodeScale?: number;
  /** Adds a Void element so the file reaches about this many bytes. */
  padTo?: number;
  /** A Title element in Info. */
  title?: string;
  /** MuxingApp and WritingApp in Info, as an encoder writes them. */
  apps?: [muxing: string, writing: string];
  /** A Tags element with one SimpleTag per pair. */
  tags?: [name: string, value: string][];
}

/** A minimal WebM: EBML header, Info, Tracks and one Cluster with two blocks. */
export function webm(options: WebmOptions = {}): Buffer {
  const header = el(0x1a45dfa3, el(0x4282, Buffer.from(options.docType ?? 'webm')));
  const info = el(
    0x1549a966,
    Buffer.concat([
      el(0x2ad7b1, uint(options.timecodeScale ?? 1_000_000)),
      ...(options.durationMs === undefined ? [] : [el(0x4489, float64(options.durationMs))]),
      ...(options.title === undefined ? [] : [el(0x7ba9, Buffer.from(options.title))]),
      ...(options.apps === undefined
        ? []
        : [el(0x4d80, Buffer.from(options.apps[0])), el(0x5741, Buffer.from(options.apps[1]))]),
    ]),
  );
  const tags =
    options.tags === undefined
      ? []
      : [
          el(
            0x1254c367,
            el(
              0x7373,
              Buffer.concat(
                options.tags.map(([name, value]) =>
                  el(
                    0x67c8,
                    Buffer.concat([el(0x45a3, Buffer.from(name)), el(0x4487, Buffer.from(value))]),
                  ),
                ),
              ),
            ),
          ),
        ];
  const track = (number: number, type: number, codec: string, extra: Buffer[] = []) =>
    el(
      0xae,
      Buffer.concat([
        el(0xd7, uint(number)),
        el(0x83, uint(type)),
        el(0x86, Buffer.from(codec)),
        ...extra,
      ]),
    );
  const audio = el(
    0xe1,
    Buffer.concat([
      el(0xb5, float64(options.sampleRate ?? 48_000)),
      el(0x9f, uint(options.channels ?? 1)),
    ]),
  );
  const tracks = el(
    0x1654ae6b,
    Buffer.concat([
      track(1, 1, options.codec ?? 'V_VP9'),
      ...(options.audio ?? ['A_OPUS']).map((codec, i) => track(2 + i, 2, codec, [audio])),
    ]),
  );
  const last = options.lastBlockMs ?? 1000;
  const block = (ms: number) => {
    const b = Buffer.from([0x81, 0, 0, 0x80, 0, 0, 0, 0]);
    b.writeInt16BE(ms, 1);
    return el(0xa3, b);
  };
  const cluster = el(
    0x1f43b675,
    Buffer.concat([el(0xe7, uint(0)), block(0), block(Math.min(last, 30_000))]),
  );
  let body = Buffer.concat(
    options.noBlocks === true ? [info, tracks, ...tags] : [info, tracks, ...tags, cluster],
  );
  if (last > 30_000 && options.noBlocks !== true) {
    const later = el(0x1f43b675, Buffer.concat([el(0xe7, uint(last)), block(0)]));
    body = Buffer.concat([body, later]);
  }
  const size = header.length + body.length + 12 + 9;
  if (options.padTo !== undefined && options.padTo > size) {
    body = Buffer.concat([body, el(0xec, Buffer.alloc(options.padTo - size))]);
  }
  return Buffer.concat([header, el(0x18538067, body)]);
}
