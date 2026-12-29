import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ERROR_CATALOGUE, isErrorCode } from '@spur/domain';
import type { Clock } from '@spur/ports';
import { z } from 'zod';
import { type SpurApiClient, ToolFailure } from './client.ts';
import { DATA_NOTE } from './data-block.ts';
import {
  ExplainErrorQuery,
  GetRunQuery,
  GetStatsQuery,
  ListChannelsQuery,
  ListPartnerGroupsQuery,
  ListPartnersQuery,
  ListRoutesQuery,
  ListRunsQuery,
  ListTranslationRulesQuery,
  ResolveTranslationQuery,
} from './documents.ts';
import {
  DAY_MS,
  id,
  PARTNER_TEXT,
  pageSize,
  readOnly,
  short,
  type ToolRunner,
} from './tool-kit.ts';

// The remaining read tools (WP-817 deliverable 1, P8 backlog entry 8 "Example tools"). Each tool
// call sends exactly one persisted operation (REQ-MCP-004), so the API writes one audit entry per
// call (REQ-MCP-008). Lists page at 50 by default and 200 at most (REQ-MCP-005): through the API's
// cursor where it pages, else over the API's whole list with a cursor of this server.

export const READ_TOOL_NAMES = [
  'list_runs',
  'get_run',
  'get_stats',
  'list_partners',
  'list_partner_groups',
  'list_channels',
  'list_routes',
  'list_translation_rules',
  'resolve_translation',
  'explain_error',
];

const EDITYPES = [
  'EDIFACT',
  'X12',
  'XML',
  'JSON',
  'CSV',
  'FIXED',
  'RAW',
  'IDOC',
  'TRADACOMS',
  'XLSX',
  'TEMPLATE',
] as const;
const editype = z.enum(EDITYPES);
const after = () => short(500).optional().describe('endCursor of the previous page.');
const iso = () => z.iso.datetime({ offset: true });

// -- Results. GraphQL fixes their shape; Zod checks it at the boundary (AGENTS.md).

const ref = z.object({ code: z.string() }).nullable();
const idRef = z.object({ id: z.string(), code: z.string() });
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const connection = <T extends z.ZodType>(node: T) =>
  z.object({ pageInfo, edges: z.array(z.object({ node })) });
const run = z.object({
  id: z.string(),
  trigger: z.string(),
  status: z.string(),
  route: idRef.nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  counts: z.object({ pending: z.number(), ok: z.number(), error: z.number() }),
});
const counts = { filesReceived: z.number(), documents: z.number(), filesSent: z.number() };
const stats = z.object({
  from: z.string(),
  to: z.string(),
  bucket: z.string(),
  totals: z.object({ ...counts, errors: z.number(), ackOverdue: z.number() }),
  series: z.array(z.object({ at: z.string(), ...counts, errors: z.number() })),
  errorsByCode: z.array(z.object({ key: z.string(), count: z.number() })),
});
const partner = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  isSelf: z.boolean(),
  active: z.boolean(),
  ackSlaMinutes: z.number().nullable(),
  identifiers: z.array(
    z.object({ standard: z.string(), qualifier: z.string(), value: z.string() }),
  ),
});
const group = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  members: z.array(idRef),
});
const channel = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  direction: z.string(),
  type: z.string(),
  active: z.boolean(),
  hasSecret: z.boolean(),
  scheduleCron: z.string().nullable(),
  timezone: z.string().nullable(),
  lastSuccessAt: z.string().nullable(),
  consecutiveFailures: z.number(),
  lastErrorCode: z.string().nullable(),
});
const leg = {
  seq: z.number(),
  channel: z.object({ code: z.string() }),
  editype: z.string().nullable(),
  messageType: z.string().nullable(),
};
const route = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  mode: z.string(),
  active: z.boolean(),
  inbound: z.array(
    z.object({
      ...leg,
      fixedFromPartner: ref,
      fixedToPartner: ref,
      unknownPartnerPolicy: z.string(),
    }),
  ),
  outbound: z.array(
    z.object({ ...leg, toPartner: ref, toGroup: ref, testIndicator: z.boolean().nullable() }),
  ),
});
const rule = z.object({
  id: z.string(),
  fromEditype: z.string(),
  fromMessageType: z.string(),
  alt: z.string(),
  fromPartner: ref,
  fromGroup: ref,
  toPartner: ref,
  toGroup: ref,
  mapping: idRef,
  pinnedVersion: z.object({ version: z.number() }).nullable(),
  priority: z.number(),
  active: z.boolean(),
});
const resolution = z.object({
  rule: rule.nullable(),
  score: z.number().nullable(),
  candidates: z.array(z.object({ score: z.number(), rule })),
  errorCode: z.string().nullable(),
});
const artifactError = z.object({
  id: z.string(),
  status: z.string(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      severity: z.string(),
      retryable: z.boolean(),
      tenantCode: z.string().nullable(),
      details: z.unknown(),
    })
    .nullable(),
});

// -- Paging over a whole list (channels, routes and rules are not connections in the API).

const OFFSET = /^o:(\d{1,7})$/;
const offsetCursor = (n: number) => Buffer.from(`o:${n}`).toString('base64url');

/** The offset an `after` cursor of this server holds; 0 without one. */
function offsetOf(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const match = OFFSET.exec(Buffer.from(cursor, 'base64url').toString('latin1'));
  if (match?.[1] === undefined) {
    throw new ToolFailure('BAD_USER_INPUT', 'after is not an endCursor of this tool');
  }
  return Number(match[1]);
}

function pageOf<T>(items: readonly T[], start: number, first: number) {
  const end = start + first;
  const hasNextPage = end < items.length;
  return {
    items: items.slice(start, end),
    hasNextPage,
    endCursor: hasNextPage ? offsetCursor(end) : null,
  };
}

const connectionPage = <T>(c: { pageInfo: z.infer<typeof pageInfo>; edges: { node: T }[] }) => ({
  items: c.edges.map((e) => e.node),
  hasNextPage: c.pageInfo.hasNextPage,
  endCursor: c.pageInfo.endCursor,
});

export function registerReadTools(
  server: McpServer,
  deps: { client: SpurApiClient; clock: Clock; run: ToolRunner },
): void {
  const { client, clock, run: runTool } = deps;
  const tool = <S extends z.ZodObject>(
    name: string,
    title: string,
    description: string,
    inputSchema: S,
    body: Parameters<typeof runTool<z.infer<S>>>[1],
  ) =>
    server.registerTool(
      name,
      { title, description: `${description} ${DATA_NOTE}`, inputSchema, annotations: readOnly },
      // The SDK infers the argument type from the schema; the runner takes it as parsed.
      runTool(name, body) as never,
    );
  const pageNote = 'Pages at 50 by default and at most 200; pass endCursor as after for the next.';

  const runsInput = z
    .object({
      trigger: z
        .array(z.enum(['SCHEDULE', 'EVENT', 'MANUAL', 'RETRY', 'REPROCESS', 'RESEND']))
        .max(6)
        .optional(),
      status: z
        .array(z.enum(['RUNNING', 'OK', 'ERROR']))
        .max(3)
        .optional(),
      routeId: id().optional(),
      from: iso().optional(),
      to: iso().optional(),
      first: pageSize(),
      after: after(),
    })
    .strict();
  tool(
    'list_runs',
    'List runs',
    `Lists runs (scheduled, event, manual, retry, reprocess and resend), newest first, with their counts. ${pageNote}`,
    runsInput,
    async ({ first, after: cursor, ...filter }, call) => {
      const data = await client.request(
        call,
        ListRunsQuery,
        { filter, first, ...(cursor ? { after: cursor } : {}) },
        z.object({ runs: connection(run) }),
      );
      const page = connectionPage(data.runs);
      return { runs: page.items, hasNextPage: page.hasNextPage, endCursor: page.endCursor };
    },
  );

  tool(
    'get_run',
    'Get a run',
    'Reads one run by id: trigger, status, route, start and end, and its pending, ok and error counts.',
    z.object({ id: id().describe('Run id.') }).strict(),
    async ({ id: runId }, call) => {
      const data = await client.request(
        call,
        GetRunQuery,
        { id: runId },
        z.object({ run: run.nullable() }),
      );
      if (data.run === null) throw new ToolFailure('NOT_FOUND', 'No such run');
      return data.run;
    },
  );

  const statsInput = z
    .object({
      from: iso().optional().describe('Start; default 24 hours before to.'),
      to: iso().optional().describe('End; default now.'),
      bucket: z.enum(['HOUR', 'DAY']).default('HOUR'),
    })
    .strict();
  tool(
    'get_stats',
    'Get statistics',
    'Counts files received, documents, files sent, errors and overdue acknowledgements in a window, as totals, a series per hour or day, and errors by code.',
    statsInput,
    async ({ from, to, bucket }, call) => {
      const end = to ?? clock.now().toISOString();
      const start = from ?? new Date(new Date(end).getTime() - DAY_MS).toISOString();
      const data = await client.request(
        call,
        GetStatsQuery,
        { from: start, to: end, bucket },
        z.object({ stats }),
      );
      return data.stats;
    },
  );

  const partnersInput = z
    .object({
      search: short().optional().describe('Matches code or name.'),
      active: z.boolean().optional(),
      isSelf: z.boolean().optional(),
      groupId: id().optional(),
      first: pageSize(),
      after: after(),
    })
    .strict();
  tool(
    'list_partners',
    'List partners',
    `Lists trading partners with their identifiers; filter by groupId for a group's members. Partner names come from partners' own data. ${pageNote}`,
    partnersInput,
    async ({ first, after: cursor, ...filter }, call) => {
      const data = await client.request(
        call,
        ListPartnersQuery,
        { filter, first, ...(cursor ? { after: cursor } : {}) },
        z.object({ partners: connection(partner) }),
      );
      const page = connectionPage(data.partners);
      return { partners: page.items, hasNextPage: page.hasNextPage, endCursor: page.endCursor };
    },
  );

  const groupsInput = z
    .object({
      search: short().optional().describe('Matches code or name.'),
      first: pageSize(),
      after: after(),
    })
    .strict();
  tool(
    'list_partner_groups',
    'List partner groups',
    `Lists partner groups with the code of each member. ${pageNote}`,
    groupsInput,
    async ({ first, after: cursor, search }, call) => {
      const data = await client.request(
        call,
        ListPartnerGroupsQuery,
        { filter: search ? { search } : {}, first, ...(cursor ? { after: cursor } : {}) },
        z.object({ partnerGroups: connection(group) }),
      );
      const page = connectionPage(data.partnerGroups);
      return { groups: page.items, hasNextPage: page.hasNextPage, endCursor: page.endCursor };
    },
  );

  const channelsInput = z
    .object({ direction: z.enum(['IN', 'OUT']).optional(), first: pageSize(), after: after() })
    .strict();
  tool(
    'list_channels',
    'List channels',
    `Lists channels with their type, schedule and health (last success, consecutive failures, last error code); never settings or secrets. ${pageNote}`,
    channelsInput,
    async ({ direction, first, after: cursor }, call) => {
      const start = offsetOf(cursor);
      const data = await client.request(
        call,
        ListChannelsQuery,
        direction ? { direction } : {},
        z.object({ channels: z.array(channel) }),
      );
      const page = pageOf(data.channels, start, first);
      return { channels: page.items, hasNextPage: page.hasNextPage, endCursor: page.endCursor };
    },
  );

  const wholeListInput = z.object({ first: pageSize(), after: after() }).strict();
  tool(
    'list_routes',
    'List routes',
    `Lists routes with their inbound and outbound legs by channel, message type and partner code. ${pageNote}`,
    wholeListInput,
    async ({ first, after: cursor }, call) => {
      const start = offsetOf(cursor);
      const data = await client.request(
        call,
        ListRoutesQuery,
        {},
        z.object({ routes: z.array(route) }),
      );
      const page = pageOf(data.routes, start, first);
      return { routes: page.items, hasNextPage: page.hasNextPage, endCursor: page.endCursor };
    },
  );

  const rulesInput = z
    .object({
      fromEditype: editype.optional(),
      fromMessageType: short(35).optional(),
      mappingId: id().optional(),
      partnerId: id().optional(),
      active: z.boolean().optional(),
      first: pageSize(),
      after: after(),
    })
    .strict();
  tool(
    'list_translation_rules',
    'List translation rules',
    `Lists translation rules: the message type and partners each matches, its mapping, pinned version and priority. ${pageNote}`,
    rulesInput,
    async ({ first, after: cursor, ...filter }, call) => {
      const start = offsetOf(cursor);
      const data = await client.request(
        call,
        ListTranslationRulesQuery,
        { filter },
        z.object({ translationRules: z.array(rule) }),
      );
      const page = pageOf(data.translationRules, start, first);
      return { rules: page.items, hasNextPage: page.hasNextPage, endCursor: page.endCursor };
    },
  );

  const resolveInput = z
    .object({
      fromEditype: editype,
      fromMessageType: short(35),
      alt: z.string().max(35).optional(),
      fromPartnerId: id().optional(),
      toPartnerId: id().optional(),
    })
    .strict();
  tool(
    'resolve_translation',
    'Resolve a translation',
    'Tells which translation rule, and so which mapping, a document of this type between these partners would use, with the other candidates and their scores, or the error code when none or several match.',
    resolveInput,
    async (input, call) => {
      const data = await client.request(
        call,
        ResolveTranslationQuery,
        { input },
        z.object({ resolveTranslation: resolution }),
      );
      return data.resolveTranslation;
    },
  );

  tool(
    'explain_error',
    'Explain an error',
    `Explains the error of a file or document: the error as it occurred (message, severity, retryable flag, the tenant's own code, details) beside its error catalogue entry (default severity, whether a retry may succeed without a change, and the help text). The spur://errors resource lists the whole catalogue. ${PARTNER_TEXT}`,
    z.object({ artifactId: id().describe('Artifact id.') }).strict(),
    async ({ artifactId }, call) => {
      const data = await client.request(
        call,
        ExplainErrorQuery,
        { id: artifactId },
        z.object({ artifact: artifactError.nullable() }),
      );
      if (data.artifact === null) throw new ToolFailure('NOT_FOUND', 'No such artifact');
      const { error } = data.artifact;
      const code = error?.code;
      const catalogue =
        code !== undefined && isErrorCode(code) ? { code, ...ERROR_CATALOGUE[code] } : null;
      return { artifactId, status: data.artifact.status, error, catalogue };
    },
  );
}
