import { createHash } from 'node:crypto';

/** One synthetic file of a load run. */
export interface LoadFile {
  index: number;
  partner: number;
  name: string;
  bytes: Buffer;
}

/** Deterministic digits from the seed and a label: SHA-256, read as decimal. */
function digits(seed: string, label: string, length: number): string {
  let out = '';
  let counter = 0;
  while (out.length < length) {
    const hash = createHash('sha256').update(`${seed}/${label}/${counter}`).digest();
    for (const byte of hash) if (out.length < length) out += String(byte % 10);
    counter += 1;
  }
  return out.replace(/^0/, '1');
}

export const partnerId = (partner: number): string => `LOADP${String(partner).padStart(4, '0')}`;

/**
 * File `index` of a run with `seed`: an EDIFACT ORDERS D96A interchange from synthetic partner
 * `index % partners` to Spur, with `lines` line items. Content depends only on the inputs, so
 * two runs with one seed send the same file set (AC8). All values are synthetic.
 */
export function loadFile(seed: string, index: number, partners: number, lines: number): LoadFile {
  const partner = index % partners;
  const ref = digits(seed, `ref-${index}`, 9);
  const order = digits(seed, `order-${index}`, 8);
  const body: string[] = [
    `UNH+1+ORDERS:D:96A:UN'`,
    `BGM+220+PO${order}+9'`,
    `DTM+137:20261221:102'`,
    // The parties group the ORDERS grammar requires (WP-608: files must parse to be sent).
    `NAD+BY+${partnerId(partner)}::9'`,
    `NAD+SU+SPUR::9'`,
  ];
  for (let line = 1; line <= lines; line += 1) {
    body.push(
      `LIN+${line}++40${digits(seed, `gtin-${index}-${line}`, 11)}:EN'`,
      `QTY+21:${Number(digits(seed, `qty-${index}-${line}`, 3)) % 500 || 1}'`,
    );
  }
  // No CNT: the sample ORDERS grammar has no such record, and unknown records are errors.
  body.push(`UNS+S'`);
  body.push(`UNT+${body.length + 1}+1'`);
  const text = `UNA:+.? 'UNB+UNOC:3+${partnerId(partner)}:ZZ+SPUR:ZZ+261221:1200+${ref}'${body.join('')}UNZ+1+${ref}'`;
  const name = `${partnerId(partner)}-${String(index).padStart(7, '0')}-${ref}.edi`;
  return { index, partner, name, bytes: Buffer.from(text, 'latin1') };
}

/** SHA-256 over the names and contents of a file set, in order: equal sets give equal digests. */
export function fileSetDigest(files: Iterable<Pick<LoadFile, 'name' | 'bytes'>>): string {
  const hash = createHash('sha256');
  for (const f of files) {
    hash.update(f.name);
    hash.update('\0');
    hash.update(createHash('sha256').update(f.bytes).digest());
  }
  return hash.digest('hex');
}
