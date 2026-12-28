// The workbook package: a zip of SpreadsheetML parts (ECMA-376 Part 1 and Part 2, Open Packaging
// Conventions). Q-938: no spreadsheet library passes the gates with a synchronous API, so the
// codec reads and writes the parts itself, on `fflate` (zip; ADR-011 lists it for bundle archives).
import { SpurError } from '@spur/domain';
import { Inflate, strToU8, zipSync } from 'fflate';
import { isoToSerial } from './cells.ts';
import { encodeXstring } from './xml.ts';

// Q-939 point 6: caps on the bytes actually inflated, sized for the 1,024 MiB `process`
// Lambda that also holds the input, the decoded text and the tree.
/** Most bytes one part may inflate to. */
export const MAX_XLSX_PART_BYTES = 64 * 1024 * 1024;
/** Most bytes all the parts one read inflates may add up to. */
export const MAX_XLSX_TOTAL_BYTES = 128 * 1024 * 1024;

const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];
/** Compressed bytes inflated per step, so the caps stop a hostile stream early. */
const INFLATE_STEP = 4096;

const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_DOC_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** The content type of a workbook part the codec reads. */
export const WORKBOOK_TYPES: ReadonlySet<string> = new Set([
  `${CT}.sheet.main+xml`,
  `${CT}.template.main+xml`,
]);

interface ZipEntry {
  readonly method: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly localOffset: number;
}

const notZip = (): SpurError =>
  new SpurError('PARSE_SYNTAX', 'The input is not a readable zip file');

const textDecoder = new (
  globalThis as unknown as {
    TextDecoder: new (label: string) => { decode(input: Uint8Array): string };
  }
).TextDecoder('utf-8');

/**
 * The zip entries of a workbook (PKWARE APPNOTE: central directory, local headers, zip64), each
 * inflated on demand. Sizes the zip declares are never trusted for allocation: inflation streams
 * in small steps and stops past the part cap, the part's declared size or the total cap.
 */
export class ZipParts {
  readonly names: readonly string[];
  readonly #input: Uint8Array;
  readonly #view: DataView;
  readonly #entries = new Map<string, ZipEntry>();
  readonly #maxPartBytes: number;
  readonly #maxTotalBytes: number;
  #total = 0;

  constructor(
    input: Uint8Array,
    maxPartBytes = MAX_XLSX_PART_BYTES,
    maxTotalBytes = MAX_XLSX_TOTAL_BYTES,
  ) {
    if (!ZIP_SIGNATURE.every((byte, i) => input[i] === byte)) {
      throw new SpurError(
        'PARSE_SYNTAX',
        'The input is not a zip file; xlsx needs an Office Open XML workbook',
      );
    }
    this.#input = input;
    this.#view = new DataView(input.buffer, input.byteOffset, input.byteLength);
    this.#maxPartBytes = maxPartBytes;
    this.#maxTotalBytes = maxTotalBytes;
    this.#readDirectory();
    this.names = [...this.#entries.keys()];
  }

  #u16(at: number): number {
    if (at < 0 || at + 2 > this.#input.length) throw notZip();
    return this.#view.getUint16(at, true);
  }

  #u32(at: number): number {
    if (at < 0 || at + 4 > this.#input.length) throw notZip();
    return this.#view.getUint32(at, true);
  }

  #u64(at: number): number {
    const n = this.#u32(at) + this.#u32(at + 4) * 2 ** 32;
    if (n > Number.MAX_SAFE_INTEGER) throw notZip();
    return n;
  }

  #readDirectory(): void {
    const input = this.#input;
    let end = -1;
    for (let at = input.length - 22; at >= Math.max(0, input.length - 65_557); at--) {
      if (this.#u32(at) === 0x06054b50) {
        end = at;
        break;
      }
    }
    if (end < 0) throw notZip();
    let count = this.#u16(end + 10);
    let offset = this.#u32(end + 16);
    if (
      (count === 0xffff || offset === 0xffffffff) &&
      end >= 20 &&
      this.#u32(end - 20) === 0x07064b50
    ) {
      const end64 = this.#u64(end - 12);
      if (this.#u32(end64) !== 0x06064b50) throw notZip();
      count = this.#u64(end64 + 32);
      offset = this.#u64(end64 + 48);
    }
    for (let i = 0; i < count; i++) {
      if (this.#u32(offset) !== 0x02014b50) throw notZip();
      const flags = this.#u16(offset + 8);
      const method = this.#u16(offset + 10);
      let compressedSize = this.#u32(offset + 20);
      let size = this.#u32(offset + 24);
      const nameLength = this.#u16(offset + 28);
      const extraLength = this.#u16(offset + 30);
      const commentLength = this.#u16(offset + 32);
      let localOffset = this.#u32(offset + 42);
      const nameAt = offset + 46;
      if (nameAt + nameLength + extraLength > input.length) throw notZip();
      // Zip64: the sizes and offset that overflow 32 bits move to extra field 0x0001, in order.
      for (let x = nameAt + nameLength; x + 4 <= nameAt + nameLength + extraLength; ) {
        const id = this.#u16(x);
        const length = this.#u16(x + 2);
        if (id === 0x0001) {
          let at = x + 4;
          if (size === 0xffffffff) {
            size = this.#u64(at);
            at += 8;
          }
          if (compressedSize === 0xffffffff) {
            compressedSize = this.#u64(at);
            at += 8;
          }
          if (localOffset === 0xffffffff) localOffset = this.#u64(at);
        }
        x += 4 + length;
      }
      if (flags & 1) {
        throw new SpurError('PARSE_SYNTAX', 'The zip file is encrypted; it is not read');
      }
      const name = textDecoder.decode(input.subarray(nameAt, nameAt + nameLength));
      this.#entries.set(name, { method, compressedSize, size, localOffset });
      offset = nameAt + nameLength + extraLength + commentLength;
    }
  }

  /**
   * The bytes of part `name` (no leading `/`), or undefined when the zip has no such entry.
   * `label` names the part in issues; part names come from the file and are never echoed.
   */
  read(name: string, label: string): Uint8Array | undefined {
    const entry = this.#entries.get(name);
    if (entry === undefined) return undefined;
    const limit = Math.min(this.#maxPartBytes, entry.size);
    const tooBig = (): SpurError =>
      new SpurError(
        'PARSE_SYNTAX',
        this.#total > this.#maxTotalBytes
          ? `The workbook inflates past ${this.#maxTotalBytes} bytes; it is not read`
          : `The ${label} inflates past ${limit} bytes; it is not read`,
        { details: { maxPartBytes: this.#maxPartBytes, maxTotalBytes: this.#maxTotalBytes } },
      );
    if (entry.size > this.#maxPartBytes) {
      throw new SpurError(
        'PARSE_SYNTAX',
        `The ${label} declares more than ${this.#maxPartBytes} bytes; it is not read`,
        { details: { maxPartBytes: this.#maxPartBytes } },
      );
    }
    const local = entry.localOffset;
    if (this.#u32(local) !== 0x04034b50) throw notZip();
    const start = local + 30 + this.#u16(local + 26) + this.#u16(local + 28);
    const data = this.#input.subarray(start, start + entry.compressedSize);
    if (start + entry.compressedSize > this.#input.length) throw notZip();
    if (entry.method === 0) {
      this.#total += data.length;
      if (data.length > limit || this.#total > this.#maxTotalBytes) throw tooBig();
      return data;
    }
    if (entry.method !== 8) {
      throw new SpurError('PARSE_SYNTAX', `The ${label} uses a compression method xlsx does not`);
    }
    const chunks: Uint8Array[] = [];
    let produced = 0;
    const inflate = new Inflate((chunk) => {
      produced += chunk.length;
      this.#total += chunk.length;
      if (produced > limit || this.#total > this.#maxTotalBytes) throw tooBig();
      chunks.push(chunk);
    });
    try {
      for (let at = 0; at < data.length || at === 0; at += INFLATE_STEP) {
        const last = at + INFLATE_STEP >= data.length;
        inflate.push(data.subarray(at, at + INFLATE_STEP), last);
        if (last) break;
      }
    } catch (error) {
      if (error instanceof SpurError) throw error;
      throw new SpurError('PARSE_SYNTAX', `The ${label} is not valid deflate data`);
    }
    const out = new Uint8Array(produced);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }
}

/** A date cell (written as a 1900-system serial with a date style) and a formula cell. */
export interface XlsxDateCell {
  /** ISO 8601 date `YYYY-MM-DD`, or date-time `YYYY-MM-DDTHH:MM:SS[.fff]` (no zone). */
  readonly date: string;
}

export interface XlsxFormulaCell {
  readonly formula: string;
  /** The cached result; leave it out for a formula never calculated. */
  readonly cached?: string | number | boolean;
}

/** A cell to write: text, number, boolean, date, formula, or empty (`null`, `undefined`). */
export type XlsxCell =
  string | number | boolean | null | undefined | XlsxDateCell | XlsxFormulaCell;

export interface XlsxSheet {
  readonly name: string;
  readonly rows: readonly (readonly XlsxCell[])[];
}

export interface XlsxBuildOptions {
  /** Text cells go to a shared strings part, as Excel writes them; default inline strings. */
  readonly sharedStrings?: boolean;
}

/** Style indexes in the styles part this builder writes. */
const STYLE_DATE = 1;
const STYLE_DATE_TIME = 2;

const STYLES = `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="22" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`;

/** Column letters of a 0-based column index (`0` is `A`). */
export function columnName(index: number): string {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

function numberText(n: number): string {
  if (!Number.isFinite(n)) throw new RangeError('a number cell must be finite');
  return String(n);
}

/**
 * Builds a workbook: one worksheet per sheet, in order. Output is deterministic for a given
 * `fflate` version (fixed entry times). The xlsx writer uses it; fixtures and tests use it too.
 */
export function buildXlsxWorkbook(
  sheets: readonly XlsxSheet[],
  options: XlsxBuildOptions = {},
): Uint8Array {
  const strings = new Map<string, number>();
  const text = (value: string, ref: string): string => {
    if (!options.sharedStrings) {
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${encodeXstring(value)}</t></is></c>`;
    }
    let index = strings.get(value);
    if (index === undefined) {
      index = strings.size;
      strings.set(value, index);
    }
    return `<c r="${ref}" t="s"><v>${index}</v></c>`;
  };
  const cell = (value: XlsxCell, ref: string): string => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return text(value, ref);
    if (typeof value === 'number') return `<c r="${ref}"><v>${numberText(value)}</v></c>`;
    if (typeof value === 'boolean') return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
    if ('date' in value) {
      const style = value.date.length > 10 ? STYLE_DATE_TIME : STYLE_DATE;
      return `<c r="${ref}" s="${style}"><v>${numberText(isoToSerial(value.date))}</v></c>`;
    }
    const f = `<f>${encodeXstring(value.formula)}</f>`;
    const cached = value.cached;
    if (cached === undefined) return `<c r="${ref}">${f}</c>`;
    if (typeof cached === 'number') return `<c r="${ref}">${f}<v>${numberText(cached)}</v></c>`;
    if (typeof cached === 'boolean') {
      return `<c r="${ref}" t="b">${f}<v>${cached ? 1 : 0}</v></c>`;
    }
    return `<c r="${ref}" t="str">${f}<v>${encodeXstring(cached)}</v></c>`;
  };
  const files: Record<string, Uint8Array> = {};
  const worksheets = sheets.map((sheet, i) => {
    const rows = sheet.rows.map((cells, r) => {
      const body = cells.map((value, c) => cell(value, `${columnName(c)}${r + 1}`)).join('');
      return body === '' ? `<row r="${r + 1}"/>` : `<row r="${r + 1}">${body}</row>`;
    });
    const xml = `${XML_HEAD}<worksheet xmlns="${NS_MAIN}"><sheetData>${rows.join('')}</sheetData></worksheet>`;
    return [`worksheets/sheet${i + 1}.xml`, xml] as const;
  });
  const rels = worksheets.map(
    ([target], i) =>
      `<Relationship Id="rId${i + 1}" Type="${NS_DOC_REL}/worksheet" Target="${target}"/>`,
  );
  rels.push(
    `<Relationship Id="rId${rels.length + 1}" Type="${NS_DOC_REL}/styles" Target="styles.xml"/>`,
  );
  const overrides = [
    `<Override PartName="/xl/workbook.xml" ContentType="${CT}.sheet.main+xml"/>`,
    ...worksheets.map(
      ([target]) => `<Override PartName="/xl/${target}" ContentType="${CT}.worksheet+xml"/>`,
    ),
    `<Override PartName="/xl/styles.xml" ContentType="${CT}.styles+xml"/>`,
  ];
  if (strings.size > 0 || options.sharedStrings) {
    rels.push(
      `<Relationship Id="rId${rels.length + 1}" Type="${NS_DOC_REL}/sharedStrings" Target="sharedStrings.xml"/>`,
    );
    overrides.push(
      `<Override PartName="/xl/sharedStrings.xml" ContentType="${CT}.sharedStrings+xml"/>`,
    );
  }
  files['[Content_Types].xml'] = strToU8(
    `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`,
  );
  files['_rels/.rels'] = strToU8(
    `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${NS_DOC_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  );
  const sheetList = sheets
    .map(
      (sheet, i) =>
        `<sheet name="${encodeXstring(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
    )
    .join('');
  files['xl/workbook.xml'] = strToU8(
    `${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_DOC_REL}"><sheets>${sheetList}</sheets></workbook>`,
  );
  files['xl/_rels/workbook.xml.rels'] = strToU8(
    `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">${rels.join('')}</Relationships>`,
  );
  for (const [target, xml] of worksheets) files[`xl/${target}`] = strToU8(xml);
  files['xl/styles.xml'] = strToU8(STYLES);
  if (strings.size > 0 || options.sharedStrings) {
    const items = [...strings.keys()]
      .map((s) => `<si><t xml:space="preserve">${encodeXstring(s)}</t></si>`)
      .join('');
    files['xl/sharedStrings.xml'] = strToU8(
      `${XML_HEAD}<sst xmlns="${NS_MAIN}" count="${strings.size}" uniqueCount="${strings.size}">${items}</sst>`,
    );
  }
  return zipSync(files, { level: 6, mtime: new Date(1980, 0, 1) });
}
