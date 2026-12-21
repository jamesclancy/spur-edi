import { SpurError } from '@spur/domain';
import type { EffectiveGrammar, StructurePosition, StructureSequence } from '@spur/grammar';
import { createIssue, type Issue, type IssueKind, type IssueParams } from '../issues/index.ts';
import type { FieldValue, Node } from '../tree/types.ts';

/** One record as a codec tokenized it. */
export interface RecordToken {
  /** Record id: the segment tag, CSV record id column, fixed record id or element name. */
  readonly id: string;
  readonly fields: Record<string, FieldValue>;
  /** 1-based segment number (EDI) or line number (CSV, fixed). */
  readonly segment?: number;
  /** 0-based byte offset of the record in the source. */
  readonly offset?: number;
}

/** Where a record came from in the source. */
export interface SourcePosition {
  readonly segment?: number;
  readonly offset?: number;
}

/** Source positions of the record nodes of a parsed tree, so later checks can locate issues. */
export type SourcePositions = WeakMap<Node, SourcePosition>;

export interface BuiltTree {
  readonly tree: Node;
  readonly issues: Issue[];
  /** Segment or line number and byte offset of each record node built from a token. */
  readonly positions: SourcePositions;
}

/** A container being filled: the root or a group instance, with its place in its sequence. */
interface Frame {
  readonly seq: StructureSequence;
  readonly node: Node & { c: Node[] };
  /** Node path of the container; `''` for the root. */
  readonly path: string;
  /** Current position index in `seq`, and how often it has matched. */
  pos: number;
  count: number;
  /** Children appended so far, by `rec`, for 1-based node path indexes. */
  readonly seen: Map<string, number>;
}

interface Match {
  readonly depth: number;
  readonly index: number;
}

/**
 * Feeds record tokens through a compiled structure automaton and builds the section 9 tree, with
 * a node per group instance (Q-029), reporting `PARSE_STRUCTURE` issues (REQ-GRM-004). Each record
 * looks for the nearest open container whose sequence can take it at or after the current
 * position; a group is entered on its first child's record. The work per record is bounded by the
 * grammar, not the input, so matching is linear (REQ-GRM-003); `transitions` counts it.
 *
 * Records that cannot be placed (unknown, out of order) are kept, appended to the innermost open
 * container, so no data is lost; a repeat over `max` is placed as if allowed. Each is reported.
 */
export class TreeBuilder {
  readonly #grammar: EffectiveGrammar;
  readonly #root: Node & { c: Node[] };
  readonly #frames: Frame[];
  readonly #issues: Issue[] = [];
  readonly #positions: SourcePositions = new WeakMap();
  #last: RecordToken | undefined;
  #finished = false;
  #transitions = 0;

  constructor(grammar: EffectiveGrammar) {
    this.#grammar = grammar;
    this.#root = { rec: grammar.grammar.messageType, f: {}, c: [] };
    this.#frames = [this.#frame(grammar.structure, this.#root, '')];
  }

  /** Automaton steps taken so far: candidate checks, group entries and exits, skipped positions. */
  get transitions(): number {
    return this.#transitions;
  }

  push(token: RecordToken): void {
    if (this.#finished) throw new SpurError('INTERNAL', 'TreeBuilder.push after finish');
    this.#last = token;
    let overflow: Match | undefined;
    for (let depth = this.#frames.length - 1; depth >= 0; depth--) {
      const frame = this.#frames[depth] as Frame;
      for (const index of frame.seq.byTrigger.get(token.id) ?? []) {
        this.#transitions++;
        if (index < frame.pos) continue;
        const position = frame.seq.positions[index] as StructurePosition;
        if (index === frame.pos && frame.count >= position.max) {
          // The outermost full position wins: a full group's first record is a group repeat.
          overflow = { depth, index };
          continue;
        }
        this.#commit({ depth, index }, token);
        return;
      }
    }
    if (overflow !== undefined) {
      const frame = this.#frames[overflow.depth] as Frame;
      const position = frame.seq.positions[overflow.index] as StructurePosition;
      const path = this.#childPath(frame, position.id);
      if (position.kind === 'group') {
        this.#report(
          'group.tooMany',
          { recordId: token.id, group: position.id, max: position.max },
          path,
          token,
        );
      } else {
        this.#report('record.tooMany', { recordId: token.id, max: position.max }, path, token);
      }
      this.#commit(overflow, token);
      return;
    }
    const frame = this.#frames.at(-1) as Frame;
    const known = this.#grammar.structureRecords.has(token.id);
    this.#report(
      known ? 'record.outOfOrder' : 'record.unknown',
      { recordId: token.id },
      this.#childPath(frame, token.id),
      token,
    );
    this.#appendRecord(frame, token);
  }

  /** Closes every open container, reporting what is still missing, and returns the tree. */
  finish(): BuiltTree {
    if (!this.#finished) {
      this.#finished = true;
      while (this.#frames.length > 0) this.#close(this.#frames.pop() as Frame, this.#last);
    }
    return { tree: this.#root, issues: this.#issues, positions: this.#positions };
  }

  #frame(seq: StructureSequence, node: Node & { c: Node[] }, path: string): Frame {
    return { seq, node, path, pos: 0, count: 0, seen: new Map() };
  }

  #commit(match: Match, token: RecordToken): void {
    while (this.#frames.length - 1 > match.depth) {
      this.#transitions++;
      this.#close(this.#frames.pop() as Frame, token);
    }
    let frame = this.#frames[match.depth] as Frame;
    if (match.index > frame.pos) {
      this.#missing(frame, frame.pos, match.index, token);
      frame.pos = match.index;
      frame.count = 0;
    }
    frame.count++;
    let position = frame.seq.positions[frame.pos] as StructurePosition;
    while (position.children !== undefined) {
      this.#transitions++;
      const group: Node & { c: Node[] } = { rec: position.id, f: {}, c: [] };
      const path = this.#append(frame, group);
      frame = this.#frame(position.children, group, path);
      frame.count = 1;
      this.#frames.push(frame);
      position = position.children.positions[0] as StructurePosition;
    }
    this.#appendRecord(frame, token);
  }

  /** Reports mandatory positions in `[from, to)` of `frame` that have not matched often enough. */
  #missing(frame: Frame, from: number, to: number, at: RecordToken | undefined): void {
    for (let index = from; index < to; index++) {
      this.#transitions++;
      const position = frame.seq.positions[index] as StructurePosition;
      const count = index === frame.pos ? frame.count : 0;
      if (count >= position.min) continue;
      const path = this.#childPath(frame, position.id);
      const bounds = { count, min: position.min };
      if (position.kind === 'group') {
        this.#report(
          'group.missing',
          { recordId: position.trigger, group: position.id, ...bounds },
          path,
          at,
        );
      } else {
        this.#report('record.missing', { recordId: position.id, ...bounds }, path, at);
      }
    }
  }

  #close(frame: Frame, at: RecordToken | undefined): void {
    this.#missing(frame, frame.pos, frame.seq.positions.length, at);
  }

  /** Appends the record node for `token` and remembers where it came from. */
  #appendRecord(frame: Frame, token: RecordToken): void {
    const node: Node = { rec: token.id, f: token.fields };
    this.#positions.set(node, {
      ...(token.segment === undefined ? {} : { segment: token.segment }),
      ...(token.offset === undefined ? {} : { offset: token.offset }),
    });
    this.#append(frame, node);
  }

  /** Appends `node` to `frame`'s container and returns its node path. */
  #append(frame: Frame, node: Node): string {
    const path = this.#childPath(frame, node.rec);
    frame.seen.set(node.rec, (frame.seen.get(node.rec) ?? 0) + 1);
    frame.node.c.push(node);
    return path;
  }

  /** Node path the next child of `frame` named `rec` gets. */
  #childPath(frame: Frame, rec: string): string {
    const step = `${rec}[${(frame.seen.get(rec) ?? 0) + 1}]`;
    return frame.path === '' ? step : `${frame.path}/${step}`;
  }

  #report<K extends IssueKind>(
    kind: K,
    params: IssueParams<K>,
    nodePath: string,
    at: RecordToken | undefined,
  ): void {
    this.#issues.push(
      createIssue(
        kind,
        params,
        {
          nodePath,
          ...(at?.segment === undefined ? {} : { segment: at.segment }),
          ...(at?.offset === undefined ? {} : { offset: at.offset }),
        },
        { grammar: this.#grammar.grammar },
      ),
    );
  }
}

/** Builds a tree from a complete token sequence. */
export function buildTree(grammar: EffectiveGrammar, tokens: Iterable<RecordToken>): BuiltTree {
  const builder = new TreeBuilder(grammar);
  for (const token of tokens) builder.push(token);
  return builder.finish();
}
