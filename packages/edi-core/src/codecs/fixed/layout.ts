// Record layouts of a fixed-width grammar (section 9 fixed-width extras): where the record id sits,
// and the columns, pad character and alignment of every field. Columns count from 1 (Q-018).
import { SpurError } from '@spur/domain';
import type {
  Align,
  DecimalMark,
  FieldType,
  GrammarDocument,
  SimpleField,
  StructureNode,
  SubField,
} from '@spur/grammar';
import { type Charset, resolveCharset } from '../../charset/index.ts';

/** One column range of a record: a simple field or one composite sub-field. */
export interface Slot {
  /** Field address: `orderNumber` or `shipTo.street`. */
  readonly address: string;
  /** 0-based start column. */
  readonly start: number;
  readonly length: number;
  readonly pad: string;
  readonly align: Align;
  readonly type?: FieldType;
  readonly decimals?: number;
}

/** A field of a record layout: a simple field (one slot) or a composite (one slot per sub). */
export type LayoutField =
  | { readonly id: string; readonly slot: Slot; readonly subs?: never }
  | { readonly id: string; readonly subs: ReadonlyMap<string, Slot>; readonly slot?: never };

export interface RecordLayout {
  /** Record id in the grammar and the tree (`rec`). */
  readonly rec: string;
  /** The value at `syntax.recordId` that identifies the record; the record id when unset. */
  readonly recordId: string;
  readonly fields: readonly LayoutField[];
  readonly byId: ReadonlyMap<string, LayoutField>;
  /** Characters in a line of this record: the end of its last column. */
  readonly width: number;
}

export interface FixedLayout {
  readonly charset: Charset;
  readonly decimalMark: DecimalMark;
  /** 0-based start and length of the record id in each line. */
  readonly idStart: number;
  readonly idLength: number;
  /** Layouts by record id value found in the line. */
  readonly byRecordId: ReadonlyMap<string, RecordLayout>;
  /** Layouts by grammar record id. */
  readonly byRec: ReadonlyMap<string, RecordLayout>;
  /** Characters of a line any layout reads: the end of the record id or the widest record. */
  readonly maxWidth: number;
  /**
   * Most tree nodes one record token can add, by grammar record id: its own node plus the group
   * instances it may open as their first record. A record not listed adds one node.
   */
  readonly nodeBound: ReadonlyMap<string, number>;
  /** `strictness.length` as an issue severity. */
  readonly lengthSeverity: 'error' | 'warning';
  /** `strictness.unknownRecord` as an issue severity. */
  readonly unknownSeverity: 'error' | 'warning';
}

/** Pad character when a field sets none. */
export const DEFAULT_PAD = ' ';
/** Alignment when a field sets none. */
export const DEFAULT_ALIGN: Align = 'left';

const invalid = (message: string, details: Record<string, unknown>): SpurError =>
  new SpurError('GRAMMAR_INVALID', message, { details });

function slotOf(def: SubField | SimpleField, address: string): Slot {
  if (def.start === undefined || def.length === undefined) {
    throw invalid(`Fixed-width field ${address} needs start and length`, { field: address });
  }
  // SPEC-Q-162: a field without `pad` is padded with spaces, and one without `align` is left
  // aligned, whatever its type.
  return {
    address,
    start: def.start - 1,
    length: def.length,
    pad: def.pad ?? DEFAULT_PAD,
    align: def.align ?? DEFAULT_ALIGN,
    ...(def.type === undefined ? {} : { type: def.type }),
    ...(def.decimals === undefined ? {} : { decimals: def.decimals }),
  };
}

// SPEC-Q-183: an upper bound per record, so the codec can keep the tree within the node cap.
/**
 * Most nodes each record adds to the tree: one for itself and one for every group nested in the
 * structure that it opens as the group's first record (Q-029 builds a node per group instance).
 */
function nodeBounds(structure: readonly StructureNode[]): Map<string, number> {
  const bounds = new Map<string, number>();
  const visit = (nodes: readonly StructureNode[], opened: number): void => {
    nodes.forEach((node, index) => {
      // Only the first child of a group is entered together with the groups around it.
      const groups = index === 0 ? opened : 0;
      if (node.children === undefined) {
        bounds.set(node.record, Math.max(bounds.get(node.record) ?? 1, 1 + groups));
      } else {
        visit(node.children, groups + 1);
      }
    });
  };
  visit(structure, 0);
  return bounds;
}

const layouts = new WeakMap<GrammarDocument, FixedLayout>();

/**
 * The layout of a fixed-width grammar, built once per grammar document. A grammar without
 * `syntax.recordId`, a field without `start` and `length`, or two records with the same record id
 * value is `GRAMMAR_INVALID`.
 */
export function fixedLayout(grammar: GrammarDocument): FixedLayout {
  const cached = layouts.get(grammar);
  if (cached !== undefined) return cached;
  const syntax = grammar.syntax ?? {};
  const id = syntax.recordId;
  if (id === undefined) {
    throw invalid('A fixed-width grammar needs syntax.recordId', { grammar: grammar.messageType });
  }
  const idEnd = id.start - 1 + id.length;
  const byRecordId = new Map<string, RecordLayout>();
  const byRec = new Map<string, RecordLayout>();
  for (const [rec, def] of Object.entries(grammar.records ?? {})) {
    const fields: LayoutField[] = [];
    let width = idEnd;
    for (const field of def.fields ?? []) {
      if (field.composite === undefined) {
        const slot = slotOf(field, field.id);
        width = Math.max(width, slot.start + slot.length);
        fields.push({ id: field.id, slot });
        continue;
      }
      const subs = new Map<string, Slot>();
      for (const sub of field.composite) {
        const slot = slotOf(sub, `${field.id}.${sub.id}`);
        width = Math.max(width, slot.start + slot.length);
        subs.set(sub.id, slot);
      }
      fields.push({ id: field.id, subs });
    }
    const recordId = def.recordId ?? rec;
    if (byRecordId.has(recordId)) {
      throw invalid(`Two fixed-width records have the record id value ${recordId}`, {
        recordId,
      });
    }
    const layout: RecordLayout = {
      rec,
      recordId,
      fields,
      byId: new Map(fields.map((f) => [f.id, f])),
      width,
    };
    byRecordId.set(recordId, layout);
    byRec.set(rec, layout);
  }
  const strictness = syntax.strictness ?? {};
  const layout: FixedLayout = {
    charset: resolveCharset(syntax.charset),
    decimalMark: syntax.decimalMark ?? '.',
    idStart: id.start - 1,
    idLength: id.length,
    byRecordId,
    byRec,
    maxWidth: Math.max(idEnd, ...[...byRec.values()].map((r) => r.width)),
    nodeBound: nodeBounds(grammar.structure ?? []),
    // SPEC-Q-126: an unset strictness key counts as error.
    lengthSeverity: strictness.length === 'warn' ? 'warning' : 'error',
    unknownSeverity: strictness.unknownRecord === 'warn' ? 'warning' : 'error',
  };
  layouts.set(grammar, layout);
  return layout;
}
