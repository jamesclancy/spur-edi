// Namespace resolution through the grammar's prefix table (section 9 XML extras, Q-029).
import type { GrammarDocument } from '@spur/grammar';

/** The namespace of `xmlns` declarations, which are never fields. */
export const XMLNS_URI = 'http://www.w3.org/2000/xmlns/';
/** The `xml:` namespace, bound in every document. */
export const XML_URI = 'http://www.w3.org/XML/1998/namespace';

/** An XML Name (letters, digits, `_`, `-`, `.`, at most one `:` between NCNames). */
const NCNAME = '[\\p{L}_][\\p{L}\\p{N}\\p{M}_.\\-\\u00B7]*';
const QNAME = new RegExp(`^(?:${NCNAME}:)?${NCNAME}$`, 'u');

export const isQName = (name: string): boolean => QNAME.test(name);

/** The grammar's `syntax.namespaces`, both ways. The prefix `""` is the default namespace. */
export class NamespaceTable {
  /** Prefix to URI, in grammar order. */
  readonly byPrefix: ReadonlyMap<string, string>;
  readonly #byUri = new Map<string, string>();

  constructor(grammar: GrammarDocument) {
    const namespaces = grammar.syntax?.namespaces ?? {};
    this.byPrefix = new Map(Object.entries(namespaces));
    for (const [prefix, uri] of this.byPrefix) {
      // A URI listed under two prefixes resolves to the first one.
      if (!this.#byUri.has(uri)) this.#byUri.set(uri, prefix);
    }
    if (!this.#byUri.has(XML_URI)) this.#byUri.set(XML_URI, 'xml');
  }

  // SPEC-Q-166: names in a grammar namespace become `prefix:local` with the grammar's prefix,
  // names in no namespace stay bare; the result is the record or field id.
  /**
   * The grammar name of an element or attribute, or `undefined` when its namespace is not in the
   * grammar. `qname` is the name as the document wrote it.
   */
  resolve(uri: string, local: string): string | undefined {
    if (uri === '') return local;
    const prefix = this.#byUri.get(uri);
    if (prefix === undefined) return undefined;
    return prefix === '' ? local : `${prefix}:${local}`;
  }

  /** True when a grammar name's prefix can be written: declared, `xml`, or no prefix. */
  canWrite(name: string): boolean {
    const colon = name.indexOf(':');
    if (colon === -1) return true;
    const prefix = name.slice(0, colon);
    return prefix === 'xml' || (prefix !== '' && this.byPrefix.has(prefix));
  }
}
