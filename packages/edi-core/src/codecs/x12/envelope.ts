// X12 envelope helpers: the identifiers partner lookup needs from a parsed interchange
// (REQ-PRT-001), and writing documents into an interchange from envelope settings (REQ-ENV-001).
// Control number allocation (WP-306) and GS01 derivation stay with the caller.
import { SpurError, x12EnvelopeSettingsSchema } from '@spur/domain';
import type { GrammarDocument } from '@spur/grammar';
import type { z } from 'zod';
import type { InterchangeInfo, WriteResult } from '../../codec.ts';
import type { Issue } from '../../issues/index.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { fieldIdAt, recordDefs, setOwn } from './fields.ts';
import { X12Writer } from './writer.ts';

export type X12EnvelopeSettings = z.infer<typeof x12EnvelopeSettingsSchema>;

/** Envelope identifiers of one parsed interchange, ISA padding removed. */
export interface X12EnvelopeInfo {
  readonly senderQualifier?: string;
  readonly senderId?: string;
  readonly receiverQualifier?: string;
  readonly receiverId?: string;
  /** ISA13. */
  readonly controlNumber?: string;
  /** ISA15: `T` test, `P` production. */
  readonly usageIndicator?: string;
  /** ISA12. */
  readonly version?: string;
  readonly groups: ReadonlyArray<{
    readonly applicationSenderCode?: string;
    readonly applicationReceiverCode?: string;
    /** GS06. */
    readonly controlNumber?: string;
  }>;
  readonly documents: ReadonlyArray<{
    /** ST01. */
    readonly transactionSetId?: string;
    /** ST02. */
    readonly controlNumber?: string;
    readonly group?: number;
  }>;
}

const pick = (fields: Record<string, FieldValue>, key: string): string | undefined => {
  const value = Object.hasOwn(fields, key) ? fields[key] : undefined;
  return typeof value === 'string' ? value : undefined;
};

function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** Reads the ISA and GS identifiers of an interchange the X12 codec returned (REQ-PRT-001). */
export function x12EnvelopeInfo(interchange: InterchangeInfo): X12EnvelopeInfo {
  const isa = interchange.header.fields;
  return {
    ...defined({
      senderQualifier: pick(isa, 'ISA05'),
      senderId: pick(isa, 'ISA06'),
      receiverQualifier: pick(isa, 'ISA07'),
      receiverId: pick(isa, 'ISA08'),
      controlNumber: pick(isa, 'ISA13'),
      usageIndicator: pick(isa, 'ISA15'),
      version: pick(isa, 'ISA12'),
    }),
    groups: interchange.groups.map((g) =>
      defined({
        applicationSenderCode: pick(g.header.fields, 'GS02'),
        applicationReceiverCode: pick(g.header.fields, 'GS03'),
        controlNumber: pick(g.header.fields, 'GS06'),
      }),
    ),
    documents: interchange.documents.map((d) =>
      defined({ transactionSetId: d.messageType, controlNumber: d.reference, group: d.group }),
    ),
  };
}

/** One transaction set to write: a tree whose records run from ST to SE. */
export interface X12DocumentInput {
  readonly tree: Node;
  /** ST02 and SE02; when unset, the tree's ST02 is kept. */
  readonly controlNumber?: string;
}

export interface X12GroupInput {
  /** GS01, derived from the transaction set by the caller. */
  readonly functionalId: string;
  /** GS06 and GE02. */
  readonly controlNumber: string;
  /** GS07; defaults to `X`. */
  readonly responsibleAgency?: string;
  readonly documents: readonly X12DocumentInput[];
}

export interface X12InterchangeInput {
  /** The resolved envelope profile; validated with `x12EnvelopeSettingsSchema`. */
  readonly settings: X12EnvelopeSettings;
  /** The artifact's test flag: ISA15 `T` when true, `P` when false. */
  readonly test: boolean;
  /** ISA13 and IEA02, written as nine digits. */
  readonly controlNumber: string;
  /** GS04 as `CCYYMMDD`; ISA09 is its last six digits. From the Clock port. */
  readonly date: string;
  /** ISA10 and GS05 as four digits, hour and minute (format `HHmm`). */
  readonly time: string;
  readonly groups: readonly X12GroupInput[];
}

/**
 * Writes documents into one interchange from envelope header values (REQ-ENV-001): ISA from the
 * settings, one GS..GE per group, counts and trailer control numbers filled by the writer.
 */
export function writeX12Interchange(
  input: X12InterchangeInput,
  grammar: GrammarDocument,
): WriteResult {
  const parsed = x12EnvelopeSettingsSchema.safeParse(input.settings);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'Invalid X12 envelope settings', {
      details: {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }
  const s = parsed.data;
  const defs = recordDefs(grammar);
  const record = (tag: string, values: readonly string[]): Node => {
    const f: Record<string, FieldValue> = {};
    values.forEach((value, i) => {
      if (value !== '') setOwn(f, fieldIdAt(defs.get(tag), tag, i + 1), value);
    });
    return { rec: tag, f };
  };
  const issues: Issue[] = [];
  const children: Node[] = [
    record('ISA', [
      s.authorizationQualifier,
      s.authorizationInformation,
      s.securityQualifier,
      s.securityInformation,
      s.senderQualifier,
      s.senderId,
      s.receiverQualifier,
      s.receiverId,
      input.date.slice(2),
      input.time,
      s.repetitionSeparator,
      s.version,
      input.controlNumber,
      s.acknowledgementRequested ? '1' : '0',
      input.test ? 'T' : 'P',
      s.separators.component,
    ]),
  ];
  input.groups.forEach((group, g) => {
    children.push(
      record('GS', [
        group.functionalId,
        s.applicationSenderCode,
        s.applicationReceiverCode,
        input.date,
        input.time,
        group.controlNumber,
        group.responsibleAgency ?? 'X',
        s.gsVersion,
      ]),
    );
    group.documents.forEach((doc, d) => {
      const records = documentRecords(doc, defs, `groups[${g}].documents[${d}]`, issues);
      children.push(...records);
    });
    children.push(record('GE', []));
  });
  children.push(record('IEA', []));
  const writer = new X12Writer(grammar, {
    element: s.separators.element,
    component: s.separators.component,
    segment: s.separators.segment,
    repetition: s.repetitionSeparator,
  });
  const written = writer.write({ rec: grammar.messageType, f: {}, c: children });
  return { bytes: written.bytes, issues: [...issues, ...written.issues] };
}

/** The document's record nodes, ST02 replaced by the given control number. */
function documentRecords(
  doc: X12DocumentInput,
  defs: ReturnType<typeof recordDefs>,
  where: string,
  issues: Issue[],
): Node[] {
  const out: Node[] = [];
  const walk = (node: Node): void => {
    for (const child of node.c ?? []) {
      if (child.c === undefined) out.push(child);
      else walk(child);
    }
  };
  walk(doc.tree);
  if (out[0]?.rec !== 'ST' || out.at(-1)?.rec !== 'SE') {
    issues.push({
      code: 'ENVELOPE_INVALID',
      severity: 'error',
      message: `Document ${where} must run from ST to SE`,
    });
  }
  const first = out[0];
  if (doc.controlNumber !== undefined && first?.rec === 'ST') {
    const f = { ...first.f };
    setOwn(f, fieldIdAt(defs.get('ST'), 'ST', 2), doc.controlNumber);
    out[0] = { ...first, f };
  }
  return out;
}
