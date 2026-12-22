// Text helpers shared by the directory file parsers.

// The UNECE directory files are ASCII in code page 437 (the D.96A README says so); the box
// drawing characters in the message segment tables and the entry separators sit above 0x7f.
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

/** Ctrl-Z, the DOS end-of-file mark some directory files end with. */
const DOS_EOF = String.fromCharCode(0x1a);

/** Decodes code page 437 bytes and normalises line ends to `\n`; trailing blanks are dropped. */
export function decodeCp437(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += byte < 0x80 ? String.fromCharCode(byte) : (CP437_HIGH[byte - 0x80] ?? '?');
  }
  return out
    .replaceAll(DOS_EOF, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n');
}

/**
 * Change indicators (+ * # | - X), up to three, that the directories put in the left margin,
 * anywhere in the first six columns: `* 1001`, `#|     11`, `    | TMD`, `   *| C273`.
 */
export const CHANGE_INDICATOR = /^( {0,5})([+*#|X-]{1,3})(?= |$)/;

/** Replaces margin change indicators with blanks, keeping the other columns in place. */
export function stripIndicator(line: string): string {
  const match = CHANGE_INDICATOR.exec(line);
  if (match === null) return line;
  const width = match[0].length;
  return ' '.repeat(width) + line.slice(width);
}

/** Splits a directory file into entries at the separator lines (a run of `─` or `-`). */
export function splitEntries(text: string): string[][] {
  const entries: string[][] = [];
  let current: string[] = [];
  for (const line of text.split('\n')) {
    if (/^\s*[─-]{20,}\s*$/.test(line)) {
      entries.push(current);
      current = [];
    } else {
      current.push(line);
    }
  }
  entries.push(current);
  return entries;
}

export const indentOf = (line: string): number => line.length - line.trimStart().length;

/** Joins wrapped lines into paragraphs: single spaces inside, a blank line between paragraphs. */
export function joinParagraphs(paragraphs: readonly (readonly string[])[]): string {
  return paragraphs
    .map((lines) =>
      lines
        .map((l) => l.trim())
        .filter((l) => l !== '')
        .join(' ')
        .replace(/\s+/g, ' '),
    )
    .filter((p) => p !== '')
    .join('\n\n');
}

/**
 * Upper-case directory names (segment and composite names) become sentence case:
 * `BEGINNING OF MESSAGE` gives `Beginning of message`. Mixed-case names are kept.
 */
export function sentenceCase(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  if (trimmed !== trimmed.toUpperCase()) return trimmed;
  const lower = trimmed.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Keyword blocks (`Desc:`, `Repr:`, `Note:`, `Function:`) of a directory entry. A block runs
 * from its keyword line to the next keyword; blank lines inside it split paragraphs.
 */
export interface Blocks {
  [keyword: string]: string[][];
}

const KEYWORD = /^\s*(Desc|Repr|Note|Function):\s*(.*)$/;

/** Reads keyword blocks; `stop(line)` ends the scan (a component line, a code line). */
export function readBlocks(
  lines: readonly string[],
  stop: (line: string, inBlock: boolean) => boolean,
): { blocks: Blocks; rest: number } {
  const blocks: Blocks = {};
  let current: string[][] | undefined;
  let blank = false;
  let index = 0;
  for (; index < lines.length; index++) {
    const line = stripIndicator(lines[index] ?? '');
    const keyword = KEYWORD.exec(line);
    if (keyword) {
      const name = keyword[1] as string;
      current = blocks[name] ?? [];
      blocks[name] = current;
      current.push([keyword[2] ?? '']);
      blank = false;
      continue;
    }
    if (line.trim() === '') {
      blank = true;
      continue;
    }
    if (stop(line, current !== undefined && !blank)) break;
    if (current === undefined) continue;
    if (blank) current.push([]);
    current[current.length - 1]?.push(line);
    blank = false;
  }
  return { blocks, rest: index };
}

export const blockText = (blocks: Blocks, keyword: string): string | undefined => {
  const block = blocks[keyword];
  if (block === undefined) return undefined;
  const text = joinParagraphs(block);
  return text === '' ? undefined : text;
};
