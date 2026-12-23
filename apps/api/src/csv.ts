// A small RFC 4180 reader for code list imports (REQ-CL-001): comma separated, fields quoted with
// `"` and `""` for a quote inside, CRLF or LF line ends, an optional UTF-8 BOM. No dependency:
// the format needs nothing more.

export interface CsvRow {
  /** 1-based line of the file the row starts on. */
  line: number;
  cells: string[];
}

export type CsvResult = { ok: true; rows: CsvRow[] } | { ok: false; line: number; message: string };

/** Splits CSV text into rows; blank lines are skipped. */
export function parseCsv(text: string): CsvResult {
  const rows: CsvRow[] = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  while (i < text.length) {
    const start = line;
    const cells: string[] = [];
    let cell = '';
    let quoted = false;
    let atCellStart = true;
    for (;;) {
      if (i >= text.length) {
        if (quoted) return { ok: false, line: start, message: 'A quoted field is not closed' };
        cells.push(cell);
        break;
      }
      const c = text[i] as string;
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') {
            cell += '"';
            i += 2;
          } else {
            quoted = false;
            i += 1;
            const next = text[i];
            if (next !== undefined && next !== ',' && next !== '\r' && next !== '\n') {
              return { ok: false, line, message: 'Text after a closing quote' };
            }
          }
        } else {
          if (c === '\n') line += 1;
          cell += c;
          i += 1;
        }
        continue;
      }
      if (c === '"' && atCellStart) {
        quoted = true;
        atCellStart = false;
        i += 1;
      } else if (c === ',') {
        cells.push(cell);
        cell = '';
        atCellStart = true;
        i += 1;
      } else if (c === '\r' || c === '\n') {
        cells.push(cell);
        i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
        line += 1;
        break;
      } else if (c === '"') {
        return { ok: false, line, message: 'A quote inside an unquoted field' };
      } else {
        cell += c;
        atCellStart = false;
        i += 1;
      }
    }
    if (!(cells.length === 1 && cells[0] === '')) rows.push({ line: start, cells });
  }
  return { ok: true, rows };
}
