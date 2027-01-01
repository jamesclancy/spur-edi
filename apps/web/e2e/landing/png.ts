// WP-1002 AC7: the capture's PNGs carry the picture and nothing else. Playwright's screenshot is
// rewritten with only the chunks that draw it (RFC 2083): IHDR, PLTE, tRNS, gAMA, sRGB, one IDAT
// and IEND. Text, time, profile and any other chunk is dropped, and the image data is deflated
// again at the highest level, which keeps every pixel and makes the file smaller (Q-1162 budget).
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { pngChunks } from '../../../../tools/docs-site/src/landing/shots-manifest.ts';

const MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The chunks kept ahead of the image data, in file order. */
const KEPT = ['IHDR', 'gAMA', 'sRGB', 'PLTE', 'tRNS'];

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
}

/** The PNG with only the chunks that draw it and its image data deflated at level 9. */
export function normalisePng(buf: Buffer): Buffer {
  const chunks = pngChunks(buf);
  if (chunks[0]?.type !== 'IHDR' || chunks[chunks.length - 1]?.type !== 'IEND') {
    throw new Error('not a complete PNG file');
  }
  const idat = Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data));
  if (idat.length === 0) throw new Error('the PNG has no image data');
  const pixels = inflateSync(idat);
  const kept = chunks.filter((c) => KEPT.includes(c.type)).map((c) => chunk(c.type, c.data));
  return Buffer.concat([
    MAGIC,
    ...kept,
    chunk('IDAT', deflateSync(pixels, { level: 9, memLevel: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
