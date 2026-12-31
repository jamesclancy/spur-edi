// The grammar list's "New grammar" action (WP-825, REQ-WEB-011, REQ-GRM-020): the draft body of a
// blank grammar, a copy, or an X12 template imported in the browser. The import runs
// `importX12Definition` from @spur/grammar on the file's text, as `spur grammar import-x12` does,
// and reports problems with the same rows through the CLI's own locator (SPEC-Q-1102), so the
// template never leaves the browser. Spur bundles no ASC X12 content (ADR-012).
import { createLocator, jsonErrorAt, lineAtPosition } from '@spur/cli/src/grammar/locate.ts';
import { SpurError } from '@spur/domain';
import {
  type GeneratedCodeList,
  type GrammarDocument,
  type GrammarIssue,
  importX12Definition,
} from '@spur/grammar';
import type { Editype } from '../../gql/graphql';

/** Largest template read, in bytes: the CLI's TEMPLATE_MAX_BYTES (REQ-CON-003). */
export const TEMPLATE_MAX_BYTES = 4 * 1024 * 1024;

/** One problem of a template, as the CLI prints it. */
export interface TemplateProblem {
  /** 1-based line in the template file (SPEC-Q-1081). */
  row: number;
  /** The JSON Pointer of the problem in the template; empty for the whole file. */
  field: string;
  message: string;
}

export type TemplateImport =
  | { ok: true; grammar: GrammarDocument; codeLists: GeneratedCodeList[] }
  | { ok: false; problems: TemplateProblem[] };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The body of a blank base grammar: one record with one text field, which the grammar schema and
 * the server's compile accept for every editype. The server sets the version (Q-877).
 */
export function blankGrammar(editype: Editype, messageType: string): Record<string, unknown> {
  const kind = editype.toLowerCase();
  const field = {
    id: 'value',
    type: 'AN',
    max: 35,
    // Fixed-width fields need a position (section 9).
    ...(kind === 'fixed' ? { start: 1, length: 35 } : {}),
  };
  return {
    grammar: 1,
    editype: kind,
    messageType,
    version: 1,
    extends: null,
    // A template grammar needs its template text (CR-043).
    syntax: kind === 'template' ? { template: '' } : {},
    structure: [{ record: 'REC', min: 1, max: 1 }],
    records: { REC: { fields: [field] } },
  };
}

/** A grammar the user can read, as the copy reads it. */
export interface CopySource {
  editype: Editype;
  messageType: string;
  shared: boolean;
  body: unknown;
  extends?: { id: string } | null;
}

/**
 * The input of a copy of `source` under `messageType`. The body is copied whole; an overlay keeps
 * its base, and a shared pack is copied as a tenant grammar of its own (SPEC-Q-1104). The server
 * sets editype, message type, version and `extends` in the stored body.
 */
export function copyGrammar(
  source: CopySource,
  messageType: string,
): { body: Record<string, unknown>; extendsId?: string } {
  const body = isObject(source.body) ? { ...source.body, messageType } : { messageType };
  return source.extends ? { body, extendsId: source.extends.id } : { body };
}

/** Imports a template's text, or lists its problems with rows, as `spur grammar import-x12`. */
export function importTemplate(raw: string): TemplateImport {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch (error) {
    // V8 quotes part of the text in some messages; keep only its description of the fault.
    const detail = ((error as Error).message.split(/ in JSON at position|, "/)[0] ?? '').trim();
    const at = jsonErrorAt(text);
    return {
      ok: false,
      problems: [
        {
          row: at < 0 ? 1 : lineAtPosition(text, at),
          field: '',
          message: `is not valid JSON: ${detail}`,
        },
      ],
    };
  }
  try {
    return { ok: true, ...importX12Definition(input) };
  } catch (error) {
    if (!(error instanceof SpurError) || error.code !== 'GRAMMAR_INVALID') throw error;
    const issues = (error.details?.issues ?? []) as GrammarIssue[];
    const locate = createLocator(
      text,
      issues.map((issue) => issue.path),
    );
    return {
      ok: false,
      problems: issues.map((issue) => ({
        row: locate(issue.path),
        field: issue.path,
        message: issue.message,
      })),
    };
  }
}

/** A user error of `saveGrammarDraft`. */
export interface SaveError {
  field?: readonly string[] | null;
  code: string;
  message: string;
}

/** Splits the server's errors into those about the message type and the rest. */
export function splitSaveErrors(errors: readonly SaveError[]): {
  messageType: SaveError[];
  other: SaveError[];
} {
  const isMessageType = (e: SaveError) => e.field?.at(-1) === 'messageType';
  return {
    messageType: errors.filter(isMessageType),
    other: errors.filter((e) => !isMessageType(e)),
  };
}
