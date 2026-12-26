import { createHash } from 'node:crypto';
import type { LoadTarget } from './targets/types.ts';

/** One file of the NFR-06 check and what became of it. */
export interface FileSizeResult {
  channel: string;
  size: 'cap' | 'cap+1';
  bytes: number;
  /** `sent`, `FILE_TOO_LARGE`, `refused` (no artifact: stopped at receive), an error code or `timeout`. */
  outcome: string;
}

const LF = 0x0a;

/** The ORDERS D96A interchange of the k6 intake scripts (k6/lib/intake.js); synthetic values. */
function baseOrders(seed: string): Buffer {
  const n = Number.parseInt(createHash('sha256').update(seed).digest('hex').slice(0, 8), 16);
  const text =
    `UNA:+.? 'UNB+UNOC:3+SPURBUYER:ZZ+SPURSUPPLIER:ZZ+261221:0930+S${n}'UNH+1+ORDERS:D:96A:UN'` +
    `BGM+220+PO-${n}+9'DTM+137:20261221:102'NAD+BY+B::9'NAD+SU+S::9'LIN+1++ITEM:EN'` +
    `QTY+21:1'UNS+S'UNT+9+1'UNZ+1+S${n}'`;
  return Buffer.from(text, 'latin1');
}

/**
 * A synthetic ORDERS interchange of exactly `bytes` bytes: the base interchange, then line feeds,
 * which EDIFACT readers skip between segments.
 */
export function fileOfSize(bytes: number, seed: string): Buffer {
  const base = baseOrders(seed);
  if (base.length > bytes) {
    throw new Error(`The cap ${bytes} is smaller than the ${base.length}-byte base file`);
  }
  return Buffer.concat([base, Buffer.alloc(bytes - base.length, LF)]);
}

export interface FileSizeCheck {
  channel: string;
  cap: number;
  seed: string;
  target: LoadTarget;
  /** What became of the file sent with this name; waits for the stack. */
  observe(name: string): Promise<string>;
}

/**
 * Sends a file at the cap and one at the cap plus one byte (NFR-06) through one intake path and
 * records each outcome. A send the twin refuses with 413 (`http-in`) is FILE_TOO_LARGE at once.
 */
export async function checkFileSize(check: FileSizeCheck): Promise<FileSizeResult[]> {
  const results: FileSizeResult[] = [];
  for (const size of ['cap', 'cap+1'] as const) {
    const bytes = check.cap + (size === 'cap' ? 0 : 1);
    const name = `nfr06-${size === 'cap' ? 'at-cap' : 'over-cap'}-${check.seed}.edi`;
    let outcome: string | undefined;
    try {
      await check.target.send(name, fileOfSize(bytes, check.seed));
    } catch (error) {
      outcome = /\b413\b/.test((error as Error).message) ? 'FILE_TOO_LARGE' : 'send failed';
    }
    outcome ??= await check.observe(name);
    results.push({ channel: check.channel, size, bytes, outcome });
  }
  return results;
}
