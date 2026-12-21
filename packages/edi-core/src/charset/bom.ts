export type Bom = 'utf-8' | 'utf-16le' | 'utf-16be';

export interface BomMatch {
  readonly bom: Bom;
  readonly length: number;
}

/** Detects a UTF-8 or UTF-16 byte order mark at the start of the input. */
export function detectBom(bytes: Uint8Array): BomMatch | undefined {
  const [b0, b1, b2] = bytes;
  if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) return { bom: 'utf-8', length: 3 };
  if (b0 === 0xfe && b1 === 0xff) return { bom: 'utf-16be', length: 2 };
  if (b0 === 0xff && b1 === 0xfe) return { bom: 'utf-16le', length: 2 };
  return undefined;
}
