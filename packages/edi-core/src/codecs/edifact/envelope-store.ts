// Compact envelope details of an EDIFACT input (WP-117, Q-198 decision): numbers in typed arrays
// instead of objects, so files that pack many tiny interchanges parse within REQ-GRM-005. Each
// kept UNB, UNZ, UNG, UNE and UNH is a byte range, a segment number and the separators it was
// read with; record tokens, envelope values (REQ-PRT-001) and message references are read again
// from the retained input bytes when a caller asks for an entry, with the same scanner and mapper
// the envelope pass used, so they are exactly what that pass saw.
import iconv from 'iconv-lite';
import type { Charset } from '../../charset/index.ts';
import type { ByteRange, DocumentBoundary, FunctionalGroupInfo } from '../../codec.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import type { RecordMapper } from './records.ts';
import { type RawSegment, segmentElements } from './scanner.ts';
import type { EdifactSeparators } from './syntax.ts';

/** Marks an absent value in a table cell. Offsets, segment numbers and indexes stay below it. */
export const NONE = 0xffff_ffff;

/** Rows per chunk: tables grow by whole chunks, so growing never copies and never spikes. */
const CHUNK_ROWS = 1024;

/**
 * Rows of `width` unsigned 32-bit cells in fixed-size chunks. 32 bits are enough: a decoded input
 * is one JavaScript string, at most 2^29 characters of at most 4 bytes each, so every byte
 * offset, segment number and row index is below `NONE`.
 */
export class Table {
  readonly #width: number;
  readonly #chunks: Uint32Array[] = [];
  #rows = 0;

  constructor(width: number) {
    this.#width = width;
  }

  get length(): number {
    return this.#rows;
  }

  /** Appends a row of `NONE` cells; returns its index. */
  add(): number {
    const row = this.#rows++;
    if (row % CHUNK_ROWS === 0) {
      this.#chunks.push(new Uint32Array(CHUNK_ROWS * this.#width).fill(NONE));
    }
    return row;
  }

  get(row: number, cell: number): number {
    const chunk = this.#chunks[Math.floor(row / CHUNK_ROWS)] as Uint32Array;
    return chunk[(row % CHUNK_ROWS) * this.#width + cell] as number;
  }

  set(row: number, cell: number, value: number): void {
    const chunk = this.#chunks[Math.floor(row / CHUNK_ROWS)] as Uint32Array;
    chunk[(row % CHUNK_ROWS) * this.#width + cell] = value;
  }
}

/**
 * A read-only array of `length` entries that builds entry `i` with `at(i)` each time it is read
 * and holds none of them, so reading every entry once never keeps them all. It is a real array to
 * callers: `Array.isArray`, indexing, iteration, array methods, JSON and deep equality all work.
 */
export function lazyList<T>(length: number, at: (index: number) => T): readonly T[] {
  const index = (key: string | symbol): number | undefined => {
    if (typeof key !== 'string') return undefined;
    const n = Number(key);
    return Number.isInteger(n) && n >= 0 && n < length && String(n) === key ? n : undefined;
  };
  // The target stays empty: the length and entries come from the traps. An empty array keeps
  // the proxy an array without holding a slot per entry.
  return new Proxy([] as T[], {
    get(target, key, receiver) {
      if (key === 'length') return length;
      const i = index(key);
      return i === undefined ? Reflect.get(target, key, receiver) : at(i);
    },
    has(target, key) {
      return index(key) !== undefined || Reflect.has(target, key);
    },
    ownKeys() {
      return [...Array.from({ length }, (_, i) => String(i)), 'length'];
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === 'length') {
        return { value: length, writable: true, enumerable: false, configurable: false };
      }
      const i = index(key);
      if (i === undefined) return Reflect.getOwnPropertyDescriptor(target, key);
      return { value: at(i), writable: false, enumerable: true, configurable: true };
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  });
}

/**
 * Defines `key` on `target` as an enumerable property computed by `make` on first read, then
 * kept on that object. JSON and deep equality see it like a plain value.
 */
export function defineLazy<T extends object>(target: T, key: string, make: () => unknown): void {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      const value = make();
      Object.defineProperty(target, key, { value, enumerable: true, configurable: false });
      return value;
    },
  });
}

/** Cells of a stored segment, relative to where it starts in its row. */
const SEG = { offset: 0, end: 1, number: 2, separators: 3 } as const;
const SEG_WIDTH = 4;

/** Interchange rows: the UNB and UNZ, its range, and its kept groups and messages. */
export const IC = {
  unb: 0,
  unz: SEG_WIDTH,
  start: 2 * SEG_WIDTH,
  end: 2 * SEG_WIDTH + 1,
  /** Separators in effect after the UNB (its `separators`). */
  separators: 2 * SEG_WIDTH + 2,
  firstGroup: 2 * SEG_WIDTH + 3,
  groups: 2 * SEG_WIDTH + 4,
  firstMessage: 2 * SEG_WIDTH + 5,
  messages: 2 * SEG_WIDTH + 6,
  /** 1 when a UNA preceded the UNB. */
  una: 2 * SEG_WIDTH + 7,
  width: 2 * SEG_WIDTH + 8,
} as const;

/** Group rows: the UNG and UNE and the end of the group. */
export const GROUP = { ung: 0, une: SEG_WIDTH, end: 2 * SEG_WIDTH, width: 2 * SEG_WIDTH + 1 };

/** Message rows: the UNH, the end of the message and its group index in the interchange. */
export const MESSAGE = { unh: 0, end: SEG_WIDTH, group: SEG_WIDTH + 1, width: SEG_WIDTH + 2 };

/** Bytes of heap a separators set kept in the store costs, rounded up from V8 measurements. */
export const SEPARATORS_COST = 256;

/** The tables, the retained input and the means to read a stored segment again. */
export class EnvelopeStore {
  readonly interchanges = new Table(IC.width);
  readonly groups = new Table(GROUP.width);
  readonly messages = new Table(MESSAGE.width);
  /** Distinct separators sets, by their JSON (key order included, so JSON output is the same). */
  readonly #separators: EdifactSeparators[] = [];
  readonly #separatorIds = new Map<string, number>();
  #lastSeparators: EdifactSeparators | undefined;
  #lastId = 0;
  readonly #input: Uint8Array;
  readonly #charset: Charset;
  readonly #mapper: RecordMapper;

  /** `input` must stay unchanged while entries are read; `charset` is what it was decoded with. */
  constructor(input: Uint8Array, charset: Charset, mapper: RecordMapper) {
    this.#input = input;
    this.#charset = charset;
    this.#mapper = mapper;
  }

  /** True when `seps` is not in the store yet, so keeping it costs `SEPARATORS_COST`. */
  isNew(seps: EdifactSeparators): boolean {
    return seps !== this.#lastSeparators && !this.#separatorIds.has(JSON.stringify(seps));
  }

  #separatorId(seps: EdifactSeparators): number {
    if (seps === this.#lastSeparators) return this.#lastId;
    const key = JSON.stringify(seps);
    let id = this.#separatorIds.get(key);
    if (id === undefined) {
      id = this.#separators.length;
      this.#separators.push(seps);
      this.#separatorIds.set(key, id);
    }
    this.#lastSeparators = seps;
    this.#lastId = id;
    return id;
  }

  separators(id: number): EdifactSeparators {
    return this.#separators[id] as EdifactSeparators;
  }

  separatorsId(seps: EdifactSeparators): number {
    return this.#separatorId(seps);
  }

  /** Stores `seg` in the cells of `table` row `row` starting at `at`. */
  putSegment(table: Table, row: number, at: number, seg: RawSegment): void {
    table.set(row, at + SEG.offset, seg.offset);
    table.set(row, at + SEG.end, seg.end);
    table.set(row, at + SEG.number, seg.number);
    table.set(row, at + SEG.separators, this.#separatorId(seg.readWith ?? seg.separators));
  }

  hasSegment(table: Table, row: number, at: number): boolean {
    return table.get(row, at + SEG.offset) !== NONE;
  }

  /** The stored segment read again, with the separators in effect after it (`after`). */
  segment(table: Table, row: number, at: number, after?: number): RawSegment {
    const offset = table.get(row, at + SEG.offset);
    const end = table.get(row, at + SEG.end);
    const read = this.separators(table.get(row, at + SEG.separators));
    const text = iconv.decode(this.#input.subarray(offset, end), this.#charset.encoding, {
      stripBOM: false,
    });
    const [head, ...elements] = segmentElements(text, read);
    return {
      tag: head?.[0]?.[0] ?? '',
      elements,
      number: table.get(row, at + SEG.number),
      offset,
      end,
      separators: after === undefined ? read : this.separators(after),
    };
  }

  token(table: Table, row: number, at: number, after?: number): RecordToken {
    return this.#mapper.map(this.segment(table, row, at, after));
  }

  /** The group info of group row `row`. */
  group(row: number): FunctionalGroupInfo {
    const t = this.groups;
    const info = {
      range: { start: t.get(row, GROUP.ung + SEG.offset), end: t.get(row, GROUP.end) },
    };
    defineLazy(info, 'header', () => this.token(t, row, GROUP.ung));
    if (this.hasSegment(t, row, GROUP.une)) {
      defineLazy(info, 'trailer', () => this.token(t, row, GROUP.une));
    }
    return info as unknown as FunctionalGroupInfo;
  }

  /** The boundary of message row `row`: type and reference read again from its UNH. */
  message(row: number): DocumentBoundary {
    const t = this.messages;
    const unh = this.segment(t, row, MESSAGE.unh);
    const messageType = component(unh, 2);
    const reference = component(unh, 1);
    const group = t.get(row, MESSAGE.group);
    const range: ByteRange = { start: unh.offset, end: t.get(row, MESSAGE.end) };
    return {
      range,
      ...(messageType === '' ? {} : { messageType }),
      ...(reference === '' ? {} : { reference }),
      ...(group === NONE ? {} : { group }),
    };
  }
}

/** Component `c` (0-based) of the first repetition of element `p` (1-based). */
export const component = (seg: RawSegment, p: number, c = 0): string =>
  seg.elements[p - 1]?.[0]?.[c] ?? '';
