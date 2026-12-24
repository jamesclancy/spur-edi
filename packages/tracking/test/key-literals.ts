/** Removes line and block comments; string contents are kept. */
function stripComments(source: string): string {
  let out = '';
  let i = 0;
  let quote: string | undefined;
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (quote !== undefined) {
      out += c;
      if (c === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (c === quote) quote = undefined;
      i++;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    out += c;
    i++;
  }
  return out;
}

const PATTERN = /(?<![A-Za-z0-9_])(ACKDUE#|PROC#|QUEUED#|MERGEQ#|T#)/g;

/** The tracking-key literals (`T#`, `ACKDUE#`, `PROC#`, `QUEUED#`, `MERGEQ#`) in code outside comments. */
export function findKeyLiterals(source: string): string[] {
  return [...stripComments(source).matchAll(PATTERN)].map((m) => m[1] as string);
}
