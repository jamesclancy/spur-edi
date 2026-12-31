// Shared helpers, imported as '@lib/text' by mappings and hooks alike. Bundled in at compile time.

/** Item codes arrive as ' widget 9 ' or 'Widget-9'; we store 'WIDGET-9'. */
export function itemCode(raw: string | null): string {
  return (raw ?? '').trim().toUpperCase().replace(/\s+/g, '-');
}

/** Letters, digits, dots and dashes only, so the text is safe in a file name. */
export function fileSafe(text: string): string {
  return text.replace(/[^A-Za-z0-9.-]+/g, '-');
}
