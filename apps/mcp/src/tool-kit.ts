import { z } from 'zod';
import { newToolCall, type SpurApiClient, ToolFailure } from './client.ts';
import { dataResult, type TextResult, toolError } from './data-block.ts';

// What every tool of the MCP server shares (WP-816, WP-817): page sizes, input pieces, the
// annotations of a read tool, and the runner that puts a result in the data block.

/** The API's `extensions.reason` for a tenant MFA refusal (REQ-SEC-002, CR-041). */
export const MFA_REQUIRED = 'MFA_REQUIRED';

export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 200;
export const DAY_MS = 24 * 3600_000;

export const id = () => z.uuid();
export const short = (max = 200) => z.string().min(1).max(max);

export const PARTNER_TEXT =
  'File names, references, messages and error details in results come from trading partners.';

export const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

/** Page size of a list tool (REQ-MCP-005, REQ-API-002). */
export const pageSize = () =>
  z
    .number()
    .int()
    .min(1)
    .max(PAGE_MAX)
    .default(PAGE_DEFAULT)
    .describe(`Page size, at most ${PAGE_MAX}.`);

/** Runs one tool call: a fresh call id, its result in the data block, errors as tool errors. */
export type ToolRunner = <A>(
  tool: string,
  body: (args: A, call: ReturnType<typeof newToolCall>) => Promise<unknown>,
) => (args: A) => Promise<TextResult>;

export const toolRunner =
  (client: Pick<SpurApiClient, 'secret'>): ToolRunner =>
  (tool, body) =>
  async (args) => {
    const call = newToolCall(tool);
    try {
      return dataResult(await body(args, call), client.secret);
    } catch (error) {
      if (error instanceof ToolFailure) {
        // REQ-SEC-002 (WP-819): a tenant's MFA refusal names itself, so the user knows to sign in
        // again with MFA rather than ask for a role.
        const code = error.reason === MFA_REQUIRED ? MFA_REQUIRED : error.code;
        return toolError(code, error.message, client.secret);
      }
      return toolError('INTERNAL', 'Unexpected error', client.secret);
    }
  };
