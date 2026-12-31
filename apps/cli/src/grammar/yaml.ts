// A block-style YAML writer for JSON data, for the grammar `spur grammar import-x12` writes
// (WP-824). The CLI has no YAML library at run time (ADR-011 grants `yaml` to packages/grammar);
// grammar documents hold only objects, arrays, strings, numbers, booleans and null, so a small
// writer is enough. Every string is double-quoted (JSON escapes are valid YAML escapes), and keys
// are plain only when YAML cannot read them as anything but a string. The command reads the
// output back with `parseGrammar` before writing it.

const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const RESERVED_KEY = /^(?:y|n|yes|no|on|off|true|false|null)$/i;
/** Characters YAML does not allow unescaped inside a double-quoted scalar, or reads as breaks. */
const NON_PRINTABLE = /[\u007f-\u009f\u2028\u2029\ufeff]/g;

const quote = (text: string): string =>
  JSON.stringify(text).replace(
    NON_PRINTABLE,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

const key = (name: string): string =>
  PLAIN_KEY.test(name) && !RESERVED_KEY.test(name) ? name : quote(name);

/** The one-line form of a scalar or an empty collection; undefined for anything else. */
function inline(value: unknown): string | undefined {
  if (value === null) return 'null';
  if (typeof value === 'string') return quote(value);
  // String(-0) is "0"; YAML reads "-0" back as -0, so the grammar round-trips exactly.
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.length === 0 ? '[]' : undefined;
  return Object.keys(value as object).length === 0 ? '{}' : undefined;
}

function lines(value: unknown, indent: number, out: string[]): void {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    for (const item of value) {
      const one = inline(item);
      if (one !== undefined) {
        out.push(`${pad}- ${one}`);
        continue;
      }
      const first = out.length;
      lines(item, indent + 2, out);
      out[first] = `${pad}- ${(out[first] as string).slice(indent + 2)}`;
    }
    return;
  }
  for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
    const one = inline(child);
    if (one !== undefined) {
      out.push(`${pad}${key(name)}: ${one}`);
    } else {
      out.push(`${pad}${key(name)}:`);
      lines(child, indent + 2, out);
    }
  }
}

/** YAML text for a JSON value, ending in a newline. */
export function toYaml(value: unknown): string {
  const one = inline(value);
  if (one !== undefined) return `${one}\n`;
  const out: string[] = [];
  lines(value, 0, out);
  return `${out.join('\n')}\n`;
}
