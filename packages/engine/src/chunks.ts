import type { Editype, JobChunk } from '@spur/domain';
import { type ByteRange, createCodecRegistry, jsonArrayRanges } from '@spur/edi-core';
import { invalidElement } from './json-array.ts';

/** REQ-ENG-008, Q-218: both limits hold for every chunk. */
export const MAX_CHUNK_DOCUMENTS = 500;
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

const codecs = createCodecRegistry();

/**
 * Cuts a file into chunk jobs by byte range (REQ-ENG-008).
 *
 * - The documents are those of the envelope scan, or the elements of a top-level JSON array (Q-265).
 * - A file within both limits, one whose editype has no such scan, and one in which the scan finds
 *   no document give one chunk covering the whole file. So does a malformed JSON array: its one job
 *   fails the file.
 * - Otherwise a chunk runs from the first byte of its first document to the last byte of its last
 *   one. No document is split. A document over the byte limit is a chunk by itself. Envelope
 *   segments before, between and after chunks belong to none: the parse stage reads them from the
 *   file's own scan.
 * - An empty file has no chunk, because a job's chunk length is at least 1.
 */
export function planChunks(input: Uint8Array, editype: Editype): JobChunk[] {
  if (input.length === 0) return [];
  const whole: JobChunk = { index: 0, offset: 0, length: input.length };
  const documents = documentRanges(input, editype);
  if (documents.length === 0) return [whole];
  if (documents.length <= MAX_CHUNK_DOCUMENTS && input.length <= MAX_CHUNK_BYTES) return [whole];
  if (editype === 'json' && invalidElement(input, documents) !== undefined) return [whole];

  const chunks: JobChunk[] = [];
  let open: ByteRange | undefined;
  let count = 0;
  const close = (): void => {
    if (open === undefined) return;
    chunks.push({ index: chunks.length, offset: open.start, length: open.end - open.start });
  };
  for (const { start, end } of documents) {
    if (open !== undefined && count < MAX_CHUNK_DOCUMENTS && end - open.start <= MAX_CHUNK_BYTES) {
      open = { start: open.start, end };
      count += 1;
    } else {
      close();
      open = { start, end };
      count = 1;
    }
  }
  close();
  return chunks;
}

function documentRanges(input: Uint8Array, editype: Editype): readonly ByteRange[] {
  if (editype === 'json') return jsonArrayRanges(input) ?? [];
  const codec = codecs.has(editype) ? codecs.get(editype) : undefined;
  return codec?.scanEnvelope?.(input).flatMap((i) => i.documents.map((d) => d.range)) ?? [];
}
