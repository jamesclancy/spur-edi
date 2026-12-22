// Deterministic benchmark inputs (WP-113 AC6): the same codec, seed, size and profile give
// byte-identical files. Every value comes from the seeded generator or a fixed constant; no clock,
// locale or platform input. All business content is invented.
import { FIXED_ITEM_WIDTH } from './grammars.ts';
import { Rng } from './random.ts';
import type { Codec, Profile } from './schema.ts';

export interface GeneratedInput {
  readonly bytes: Uint8Array;
  /** EDIFACT messages or X12 transaction sets; 1 for the single-document codecs. */
  readonly documents: number;
  /** Record tokens a full tokenize yields with the bench grammar; null where not counted. */
  readonly records: number | null;
}

export interface GenerateOptions {
  readonly seed: number;
  /** Size to reach; the file ends with the first whole document at or past it. */
  readonly bytes: number;
  readonly profile?: Profile;
}

/** Size of one EDIFACT ORDERS message or X12 transaction set: "5 KB ORDERS" (REQ-GRM-014). */
export const DOCUMENT_BYTES = 5 * 1024;

/**
 * Size of one `bulk` document: long documents of long segments, so few records carry many bytes
 * and a 50 MB file stays inside the tree contract's node bound in one tokenize (REQ-GRM-005).
 */
export const BULK_DOCUMENT_BYTES = 50 * 1024;

const documentBytes = (profile: Profile): number =>
  profile === 'orders' ? DOCUMENT_BYTES : BULK_DOCUMENT_BYTES;

/** Collects text into byte chunks, so a large input is never one huge string. */
class Sink {
  readonly #chunks: Buffer[] = [];
  readonly #encoding: BufferEncoding;
  #pending: string[] = [];
  #pendingLength = 0;
  length = 0;

  constructor(encoding: BufferEncoding) {
    this.#encoding = encoding;
  }

  push(text: string): void {
    this.#pending.push(text);
    this.#pendingLength += text.length;
    this.length += Buffer.byteLength(text, this.#encoding);
    if (this.#pendingLength >= 1 << 20) this.#flush();
  }

  #flush(): void {
    this.#chunks.push(Buffer.from(this.#pending.join(''), this.#encoding));
    this.#pending = [];
    this.#pendingLength = 0;
  }

  bytes(): Uint8Array {
    this.#flush();
    const all = Buffer.concat(this.#chunks);
    return new Uint8Array(all.buffer, all.byteOffset, all.length);
  }
}

const date = (rng: Rng): string => `202612${String(rng.int(1, 28)).padStart(2, '0')}`;
const gln = (rng: Rng): string => `54${rng.digits(11)}`;

/** One D.96A ORDERS message (UNH..UNT) of about `documentBytes`; returns it and its segments. */
function edifactMessage(rng: Rng, n: number, profile: Profile): { text: string; segments: number } {
  const ref = `M${n}`;
  const segments =
    profile === 'orders'
      ? ordersHeader(rng, ref)
      : [`UNH+${ref}+ORDERS:D:96A:UN`, `BGM+220+PO${rng.digits(8)}+9`, `DTM+137:${date(rng)}:102`];
  let length = segments.reduce((sum, s) => sum + s.length + 1, 0);
  // Room for UNS, CNT and UNT.
  const reserve = 40;
  let lines = 0;
  for (;;) {
    const line = lines + 1;
    const item =
      profile === 'orders'
        ? [
            `LIN+${line}++${rng.digits(13)}:EN`,
            `PIA+1+${rng.alnum(10)}:SA`,
            `IMD+F++:::${rng.text(rng.int(15, 35))}`,
            `QTY+21:${rng.int(1, 999)}`,
            `DTM+2:${date(rng)}:102`,
            `PRI+AAA:${rng.amount(4)}`,
          ]
        : [
            `LIN+${line}++${rng.digits(13)}:EN`,
            ...Array.from(
              { length: 4 },
              () => `FTX+AAI+++${Array.from({ length: 5 }, () => rng.text(70)).join(':')}`,
            ),
          ];
    const itemLength = item.reduce((sum, s) => sum + s.length + 1, 0);
    if (lines > 0 && length + itemLength + reserve > documentBytes(profile)) break;
    segments.push(...item);
    length += itemLength;
    lines++;
  }
  segments.push('UNS+S', `CNT+2:${lines}`);
  segments.push(`UNT+${segments.length + 1}+${ref}`);
  return { text: `${segments.join("'")}'`, segments: segments.length };
}

/** The header segments of an `orders` message: dates, free text, reference, parties, currency. */
function ordersHeader(rng: Rng, ref: string): string[] {
  return [
    `UNH+${ref}+ORDERS:D:96A:UN`,
    `BGM+220+PO${rng.digits(8)}+9`,
    `DTM+137:${date(rng)}:102`,
    `DTM+2:${date(rng)}:102`,
    `FTX+AAI+++${rng.text(60)}`,
    `RFF+CT:${rng.alnum(12)}`,
    `NAD+BY+${gln(rng)}::9++${rng.text(30)}+${rng.text(30)}+${rng.text(20)}++${rng.digits(5)}+DE`,
    `CTA+OC+:${rng.text(25)}`,
    `COM+${rng.digits(10)}:TE`,
    `NAD+SU+${gln(rng)}::9`,
    `NAD+DP+${gln(rng)}::9`,
    'CUX+2:EUR:9',
  ];
}

function edifact(o: GenerateOptions, rng: Rng): GeneratedInput {
  const sink = new Sink('latin1');
  const reference = `BENCH${o.seed}`.slice(0, 14);
  sink.push(`UNB+UNOC:3+SPURBENCH:ZZ+PARTNER:ZZ+261222:0900+${reference}'`);
  let documents = 0;
  let records = 0;
  while (sink.length < o.bytes) {
    const message = edifactMessage(rng, ++documents, o.profile ?? 'orders');
    sink.push(message.text);
    records += message.segments;
  }
  sink.push(`UNZ+${documents}+${reference}'`);
  return { bytes: sink.bytes(), documents, records };
}

/** One ZZ_DEMO_ORDER transaction set (ST..SE) of about `documentBytes`. */
function x12Set(rng: Rng, n: number, profile: Profile): { text: string; segments: number } {
  const control = String(n).padStart(4, '0');
  const segments = [`ST*ZZ1*${control}`, `ZHD*DEMO-${rng.digits(8)}*${date(rng)}`];
  let length = segments.reduce((sum, s) => sum + s.length + 1, 0);
  const code = profile === 'orders' ? () => rng.alnum(rng.int(6, 20)) : () => rng.alnum(120);
  let lines = 0;
  for (;;) {
    const line = `ZLN*${lines + 1}*SKU:${code()}*${rng.int(1, 999)}`;
    if (lines > 0 && length + line.length + 1 + 30 > documentBytes(profile)) break;
    segments.push(line);
    length += line.length + 1;
    lines++;
  }
  segments.push(`ZTT*${lines}`);
  segments.push(`SE*${segments.length + 1}*${control}`);
  return { text: `${segments.join('~')}~`, segments: segments.length };
}

function x12(o: GenerateOptions, rng: Rng): GeneratedInput {
  const sink = new Sink('latin1');
  sink.push(
    'ISA*00*          *00*          *ZZ*SPURBENCH      *ZZ*PARTNER        *261222*0900*^*00501*000000001*0*T*:~',
  );
  sink.push('GS*ZZ*SPURBENCH*PARTNER*20261222*0900*1*X*005010~');
  let documents = 0;
  let records = 2;
  while (sink.length < o.bytes) {
    const set = x12Set(rng, ++documents, o.profile ?? 'orders');
    sink.push(set.text);
    records += set.segments;
  }
  sink.push(`GE*${documents}*1~IEA*1*000000001~`);
  return { bytes: sink.bytes(), documents, records: records + 2 };
}

function csv(o: GenerateOptions, rng: Rng): GeneratedInput {
  const sink = new Sink('utf8');
  sink.push('lineNumber,sku,description,quantity,price,deliveryDate\n');
  let records = 0;
  while (sink.length < o.bytes) {
    const description = rng.text(90);
    // Every fifth description holds a comma, so the quoted path is measured too.
    const quoted =
      records % 5 === 0 ? `"${description.slice(0, 40)}, ${description.slice(42)}"` : description;
    sink.push(
      `${++records},${rng.alnum(20)},${quoted},${rng.int(1, 9999)},${rng.amount(5)},${date(rng)}\n`,
    );
  }
  return { bytes: sink.bytes(), documents: 1, records };
}

function fixed(o: GenerateOptions, rng: Rng): GeneratedInput {
  const sink = new Sink('latin1');
  sink.push(`HDR${`LIST${o.seed}`.padEnd(20).slice(0, 20)}20261222\n`);
  let records = 1;
  while (sink.length < o.bytes) {
    const line = [
      'ITM',
      String(records).padStart(8, '0'),
      rng.alnum(rng.int(8, 20)).padEnd(20),
      rng.text(rng.int(40, 100)).padEnd(100),
      String(rng.int(1, 99999)).padStart(10, '0'),
      rng.amount(6).padStart(12),
      date(rng),
    ].join('');
    if (line.length !== FIXED_ITEM_WIDTH) throw new Error(`fixed line of ${line.length} bytes`);
    sink.push(`${line}\n`);
    records++;
  }
  return { bytes: sink.bytes(), documents: 1, records };
}

function json(o: GenerateOptions, rng: Rng): GeneratedInput {
  const sink = new Sink('utf8');
  sink.push(
    `{"header":{"orderNumber":"PO-${rng.digits(8)}","orderDate":"2026-12-22","buyer":{"id":"B-${rng.digits(4)}","name":"${rng.text(30)}"}},"lines":[`,
  );
  let lines = 0;
  while (sink.length < o.bytes) {
    sink.push(
      `${lines === 0 ? '' : ','}{"lineNumber":${++lines},"item":"${rng.alnum(rng.int(6, 30))}","quantity":${rng.amount(4)}}`,
    );
  }
  sink.push(']}');
  return { bytes: sink.bytes(), documents: 1, records: null };
}

function xml(o: GenerateOptions, rng: Rng): GeneratedInput {
  const sink = new Sink('utf8');
  sink.push(
    `<?xml version="1.0" encoding="UTF-8"?><acme:Order xmlns:acme="urn:example:acme:order:v1"><acme:Header id="PO-${rng.digits(8)}"><acme:Date>2026-12-22</acme:Date><acme:Buyer gln="${gln(rng)}"><acme:Name>${rng.text(30)}</acme:Name></acme:Buyer></acme:Header>`,
  );
  let lines = 0;
  while (sink.length < o.bytes) {
    sink.push(
      `<acme:Line number="${++lines}"><acme:Item>${rng.alnum(rng.int(6, 30))}</acme:Item><acme:Quantity>${rng.amount(4)}</acme:Quantity></acme:Line>`,
    );
    if (lines % 10 === 0) {
      sink.push(
        `<acme:Note lang="en"><acme:Text>${rng.text(rng.int(20, 80))} &amp; more</acme:Text></acme:Note>`,
      );
    }
  }
  sink.push('</acme:Order>');
  return { bytes: sink.bytes(), documents: 1, records: null };
}

const generators: Record<Codec, (o: GenerateOptions, rng: Rng) => GeneratedInput> = {
  edifact,
  x12,
  csv,
  fixed,
  json,
  xml,
};

/** A seeded input for `codec` of at least `o.bytes` bytes. */
export function generateInput(codec: Codec, o: GenerateOptions): GeneratedInput {
  // One stream per codec and seed, so adding a codec never changes another's input.
  return generators[codec](o, new Rng((o.seed ^ hash(codec)) >>> 0));
}

/** FNV-1a of `text`. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}
