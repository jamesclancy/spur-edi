/**
 * Section 9 "Tree model": the parsed form of any document, whatever the editype. Values stay
 * strings so nothing loses precision; typed accessors convert.
 */
export type FieldValue = string | string[] | { [subField: string]: string };

/**
 * One node of a document tree. Records carry their fields in `f`. Group instances and the root
 * are nodes too (Q-029): a group has `rec` = group name and `f` = `{}`, the root has `rec` = the
 * message type and `f` = `{}`, and both hold their children in `c`.
 */
export interface Node {
  rec: string;
  f: Record<string, FieldValue>;
  c?: Node[];
}
