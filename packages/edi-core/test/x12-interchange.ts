// Builds X12 test interchanges: the real envelope around the invented ZZ_DEMO_ORDER transaction
// set (segments ZHD, ZLN, ZTT; REQ-GRM-012). No ASC X12 transaction-set content.

export interface IsaOptions {
  readonly element?: string;
  readonly component?: string;
  readonly segment?: string;
  /** ISA11: the repetition separator for 00501, `U` for 00401. */
  readonly isa11?: string;
  readonly version?: string;
  readonly control?: string;
  readonly usage?: string;
}

const pad = (text: string, width: number): string => text.padEnd(width, ' ');

/** A fixed-width ISA segment, terminator included. */
export function isa(o: IsaOptions = {}): string {
  const e = o.element ?? '*';
  const values = [
    '00',
    pad('', 10),
    '00',
    pad('', 10),
    'ZZ',
    pad('DEMOSENDER', 15),
    'ZZ',
    pad('DEMORECEIVER', 15),
    '261221',
    '1200',
    o.isa11 ?? '^',
    o.version ?? '00501',
    o.control ?? '000000001',
    '0',
    o.usage ?? 'T',
    o.component ?? ':',
  ];
  return `ISA${e}${values.join(e)}${o.segment ?? '~'}`;
}

/** Body segments of demo order `n` (four segments, ST and SE excluded), with `*`, `:` and `~`. */
export function demoBody(n: number): string[] {
  return [`ZHD*DEMO-${n}*20261221`, `ZLN*1*SKU:ACME-${n}*3`, 'ZTT*1'];
}

/** One transaction set's segments, `*` and `:` separated, without terminators. */
export function demoSet(n: number, control = `000${n}`, count?: number): string[] {
  const body = demoBody(n);
  return [`ST*ZZ1*${control}`, ...body, `SE*${count ?? body.length + 2}*${control}`];
}

/** A whole canonical interchange with `*`, `:`, `~` and `^`. */
export function demoInterchange(
  groups: ReadonlyArray<readonly number[]> = [[1]],
  o: { control?: string; usage?: string } = {},
): string {
  const segments: string[] = [];
  groups.forEach((docs, g) => {
    segments.push(`GS*ZZ*DEMOAPP*PARTNERAPP*20261221*1200*${g + 1}*X*005010`);
    for (const n of docs) segments.push(...demoSet(n));
    segments.push(`GE*${docs.length}*${g + 1}`);
  });
  segments.push(`IEA*${groups.length}*${o.control ?? '000000001'}`);
  return isa(o) + segments.map((s) => `${s}~`).join('');
}

/** Rewrites a canonical interchange's separators. */
export function withSeparators(
  text: string,
  s: { element: string; component: string; segment: string; repetition: string },
): string {
  const map: Record<string, string> = {
    '*': s.element,
    ':': s.component,
    '~': s.segment,
    '^': s.repetition,
  };
  return text.replace(/[*:~^]/g, (c) => map[c] as string);
}
