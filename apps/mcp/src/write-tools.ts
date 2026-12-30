import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { newToolCall, type SpurApiClient, type ToolCall, ToolFailure } from './client.ts';
import { DATA_NOTE, dataError, dataResult, type TextResult, toolError } from './data-block.ts';
import {
  ListChannelsQuery,
  MeRoleQuery,
  ReprocessDocumentsMutation,
  ResendDocumentsMutation,
  RetryDocumentsMutation,
} from './documents.ts';
import { id, PARTNER_TEXT } from './tool-kit.ts';

// The write tools (WP-818, REQ-MCP-007, REQ-SEC-018, Q-955): retry, reprocess and resend, and
// nothing else. A write runs only after the human confirmed the exact call through MCP
// elicitation, a request the server sends to the client application, which the model can neither
// see nor answer. So no text the model reads (a tool result, a partner's file name, an error
// message) and nothing it writes into tool input can run a write on its own. Each call is one
// mutation made with the caller's own credential, so the API applies its tenant and role checks
// (REQ-MCP-003) and audits it (REQ-MCP-008). SPEC-Q-1038: the API writes a mutation audit entry
// for resend only; retry and reprocess are recorded by the tool-call entry. Discard, run route,
// config, secrets, users and API keys are never tools.

export const WRITE_TOOL_NAMES = ['retry_documents', 'reprocess_documents', 'resend_documents'];

/** Most ids one call takes, as the API pages (REQ-API-002). */
export const MAX_IDS = 200;
/** Ids the confirmation names; the rest are counted. */
export const SHOWN_IDS = 10;
/** How long the server waits for the human to answer a confirmation. */
export const CONFIRM_TIMEOUT_MS = 10 * 60_000;

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

// -- Can this credential write? (Deliverable 1, CR-115)

/** Roles that may run the bulk mutations (section 15: "Retry, reprocess, resend"). */
const WRITE_ROLES: ReadonlySet<string> = new Set(['OPERATOR', 'DEVELOPER', 'ADMIN']);

/**
 * `yes` when the caller's effective role is Operator or above, `no` when it is lower, null (no
 * tenant) or the API refuses the caller, `unknown` when the API could not tell (unreachable, rate
 * limited). `me { role }` is the role the API checks (CR-115): for an API key the key's own, not
 * its creator's. It is not a tool call, so it is sent without the tool-call headers.
 */
export async function checkWriteAccess(client: SpurApiClient): Promise<'yes' | 'no' | 'unknown'> {
  const answer = z.object({ me: z.object({ role: z.string().nullable() }) });
  try {
    const { me } = await client.request(null, MeRoleQuery, {}, answer);
    return me.role !== null && WRITE_ROLES.has(me.role) ? 'yes' : 'no';
  } catch (error) {
    const code = error instanceof ToolFailure ? error.code : 'INTERNAL';
    return code === 'FORBIDDEN' || code === 'UNAUTHENTICATED' ? 'no' : 'unknown';
  }
}

// -- Inputs. Not strict: any other field, such as `"confirmed": true`, is dropped unread
// (deliverable 2), so it can neither skip the confirmation nor reach the API.

const ids = () =>
  z
    .array(id())
    .min(1)
    .max(MAX_IDS)
    .describe(`Artifact ids, at most ${MAX_IDS}. Get them from search_documents.`);
const bulkInput = z.object({ ids: ids() });
const resendInput = z.object({
  ids: ids(),
  channelId: id()
    .optional()
    .describe("Outbound channel to send through; default each file's original channel."),
});
type ResendArgs = z.infer<typeof resendInput>;

// -- Results.

const userError = z.object({
  field: z.array(z.string()).nullable(),
  code: z.string(),
  message: z.string(),
});
const runPayload = z.object({
  run: z
    .object({
      id: z.string(),
      trigger: z.string(),
      status: z.string(),
      startedAt: z.string(),
      endedAt: z.string().nullable(),
      counts: z.object({ pending: z.number(), ok: z.number(), error: z.number() }),
    })
    .nullable(),
  errors: z.array(userError),
});
const channels = z.object({
  channels: z.array(z.object({ id: z.string(), code: z.string(), direction: z.string() })),
});

/** A channel code shown in a confirmation only when it is a plain identifier. */
const PLAIN_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface Plan {
  tool: string;
  /** What the human is asked to approve, e.g. `retry 3 documents`. */
  verb: string;
  ids: string[];
  /** Resend only: where the files go. */
  channel?: { id: string; code: string } | 'original';
}

/** The confirmation text: tool, count, first ids, target channel. Never partner text. */
export function confirmationMessage(plan: Plan): string {
  const shown = plan.ids.slice(0, SHOWN_IDS).join(', ');
  const more = plan.ids.length > SHOWN_IDS ? ` and ${plan.ids.length - SHOWN_IDS} more` : '';
  const lines = [
    `An AI assistant asks Spur to ${plan.verb} ${plan.ids.length} document(s).`,
    `Tool: ${plan.tool}`,
    `Documents: ${plan.ids.length}`,
    `Ids: ${shown}${more}`,
  ];
  if (plan.channel === 'original') lines.push("Channel: each file's original channel");
  else if (plan.channel !== undefined) {
    const code = PLAIN_CODE.test(plan.channel.code) ? `${plan.channel.code} ` : '';
    lines.push(`Channel: ${code}(${plan.channel.id})`);
  }
  lines.push(
    plan.tool === 'resend_documents'
      ? 'The files are sent to trading partners again.'
      : 'This starts processing in Spur.',
    'Accept only if you asked for exactly this.',
  );
  return lines.join('\n');
}

const confirmSchema = (plan: Plan) => ({
  type: 'object' as const,
  properties: {
    confirm: {
      type: 'boolean' as const,
      title: `Run ${plan.tool} on ${plan.ids.length} document(s)`,
      description: 'Tick to run it. Leave it clear, or decline, to stop.',
      default: false,
    },
  },
  required: ['confirm'],
});

class NotRun extends ToolFailure {}

export interface WriteToolDeps {
  client: SpurApiClient;
}

/** Registers the three write tools, disabled; the server enables them for Operator and above. */
export function registerWriteTools(server: McpServer, deps: WriteToolDeps): RegisteredTool[] {
  const { client } = deps;
  /** One confirmation at a time, so the human never has two to tell apart. */
  let confirming = false;

  /** Asks the human; returns only on an explicit accept with the box ticked. */
  async function confirm(plan: Plan, extra: Extra): Promise<void> {
    if (server.server.getClientCapabilities()?.elicitation?.form === undefined) {
      throw new NotRun(
        'FORBIDDEN',
        'Write tools need a client that can ask the user to confirm (MCP form elicitation); ' +
          'this client did not declare it',
      );
    }
    if (confirming) {
      throw new NotRun('CONFLICT', 'Another write is waiting for the user to confirm it');
    }
    confirming = true;
    try {
      const answer = await server.server.elicitInput(
        { mode: 'form', message: confirmationMessage(plan), requestedSchema: confirmSchema(plan) },
        { signal: extra.signal, relatedRequestId: extra.requestId, timeout: CONFIRM_TIMEOUT_MS },
      );
      if (answer.action !== 'accept' || answer.content?.confirm !== true) {
        throw new NotRun('NOT_CONFIRMED', 'The user did not confirm the call; nothing was run');
      }
    } catch (error) {
      if (error instanceof NotRun) throw error;
      throw new NotRun('NOT_CONFIRMED', 'The confirmation did not complete; nothing was run');
    } finally {
      confirming = false;
    }
  }

  /** Confirms, then sends the mutation once; per-id user errors stay in the data block. */
  const write =
    <A extends { ids: string[] }>(
      tool: string,
      body: (args: A, call: ToolCall, extra: Extra) => Promise<z.infer<typeof runPayload>>,
    ) =>
    async (args: A, extra: Extra): Promise<TextResult> => {
      const call = newToolCall(tool);
      const ids = [...new Set(args.ids)];
      try {
        const payload = await body({ ...args, ids }, call, extra);
        const result = { runId: payload.run?.id ?? null, run: payload.run, errors: payload.errors };
        // REQ-API-009: the run is still going; get_run polls it.
        return payload.run === null
          ? dataError('NOT_STARTED', result, client.secret)
          : dataResult({ ...result, poll: 'get_run' }, client.secret);
      } catch (error) {
        if (error instanceof NotRun) return toolError(error.code, error.message, client.secret);
        // An API error may echo partner text, so its message goes in the data block too.
        // The mutation may have run: name its ids (UUIDs only) so the user can check before
        // anyone calls again.
        if (error instanceof ToolFailure && error.code === 'OUTCOME_UNKNOWN') {
          return dataError(error.code, { message: error.message, ids }, client.secret);
        }
        if (error instanceof ToolFailure) {
          return dataError(error.code, { message: error.message.slice(0, 500) }, client.secret);
        }
        return toolError('INTERNAL', 'Unexpected error', client.secret);
      }
    };

  const description = (what: string) =>
    `${what} Runs only after the user confirms the exact call in their MCP client; the client ` +
    'must support form elicitation, and nothing in the arguments can confirm it. Returns the run ' +
    `to poll with get_run and an error for each id the API refused. ${PARTNER_TEXT} ${DATA_NOTE}`;
  const annotations = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  };

  type Send = (ids: string[], call: ToolCall) => Promise<z.infer<typeof runPayload>>;
  const bulk = (tool: string, title: string, verb: string, what: string, send: Send) =>
    server.registerTool(
      tool,
      { title, description: description(what), inputSchema: bulkInput, annotations },
      write(tool, async (args: z.infer<typeof bulkInput>, call, extra) => {
        await confirm({ tool, verb, ids: args.ids }, extra);
        return send(args.ids, call);
      }),
    );

  const tools = [
    bulk(
      'retry_documents',
      'Retry documents',
      'retry',
      'Retries failed files and documents from the step that failed (Operator or above).',
      async (ids, call) =>
        (
          await client.request(
            call,
            RetryDocumentsMutation,
            { ids },
            z.object({ retryArtifacts: runPayload }),
          )
        ).retryArtifacts,
    ),
    bulk(
      'reprocess_documents',
      'Reprocess files',
      'reprocess',
      'Reprocesses inbound files from the start with the current configuration (Operator or above).',
      async (ids, call) =>
        (
          await client.request(
            call,
            ReprocessDocumentsMutation,
            { ids },
            z.object({ reprocessArtifacts: runPayload }),
          )
        ).reprocessArtifacts,
    ),
    server.registerTool(
      'resend_documents',
      {
        title: 'Resend files',
        description: description(
          'Sends outbound files to trading partners again, through their original channel or ' +
            'the outbound channel given (Operator or above).',
        ),
        inputSchema: resendInput,
        annotations,
      },
      write('resend_documents', async (args: ResendArgs, call, extra) => {
        let channel: Plan['channel'] = 'original';
        if (args.channelId !== undefined) {
          const list = await client.request(
            call,
            ListChannelsQuery,
            { direction: 'OUT' },
            channels,
          );
          const found = list.channels.find((c) => c.id === args.channelId);
          if (found === undefined) throw new NotRun('NOT_FOUND', 'No outbound channel has this id');
          channel = { id: found.id, code: found.code };
        }
        await confirm({ tool: 'resend_documents', verb: 'resend', ids: args.ids, channel }, extra);
        const answer = z.object({ resendArtifacts: runPayload });
        const variables = { ids: args.ids, channelId: args.channelId ?? null };
        return (await client.request(call, ResendDocumentsMutation, variables, answer))
          .resendArtifacts;
      }),
    ),
  ];
  // Hidden until the API confirms the caller may write (deliverable 1). Set directly: before the
  // session starts there is no client to tell, and the server declares no list changes.
  for (const tool of tools) tool.enabled = false;
  return tools;
}
