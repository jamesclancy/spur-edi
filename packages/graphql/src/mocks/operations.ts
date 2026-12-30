import {
  type GraphQLField,
  type GraphQLObjectType,
  type GraphQLSchema,
  getNamedType,
  isLeafType,
  isNonNullType,
  isObjectType,
} from 'graphql';
import { mockImportPreview } from '../bundles.ts';
import { FIXTURE_IDS as I, MOCK_INVITATION_TOKEN } from './fixtures.ts';

export interface MockOperation {
  kind: 'query' | 'mutation';
  field: string;
  document: string;
  variables: Record<string, unknown>;
}

const from = '2026-12-21T00:00:00Z';
const to = '2026-12-21T23:59:59Z';
const uploadKey = 'uploads/mock/sample.edi';
/** An inbound staging key of the first fixture tenant (Q-073), as `submitInbound` requires. */
const inboundKey = `t/${I.tenant[0]}/uploads/inbound/01940000-0000-7000-8000-00000000c0e1`;
/** A config-bundle staging key of the first fixture tenant (Q-073), as the resolvers require. */
const bundleKey = `t/${I.tenant[0]}/uploads/config_bundle/01940000-0000-7000-8000-00000000c0de`;
/** Sample and code-list CSV staging keys of the first fixture tenant (Q-073). */
const sampleKey = `t/${I.tenant[0]}/uploads/sample/01940000-0000-7000-8000-00000000c0df`;
const csvKey = `t/${I.tenant[0]}/uploads/code_list_csv/01940000-0000-7000-8000-00000000c0e0`;
const [, globex, initech] = I.partner;
const counterKey = `ctl:edifact:unb:${globex}`;

/** Valid arguments from fixture ids for every query field that takes arguments. */
const QUERY_ARGS: Record<string, Record<string, unknown>> = {
  partner: { id: globex },
  partners: { filter: { active: true } },
  resolveTranslation: {
    input: { fromEditype: 'EDIFACT', fromMessageType: 'ORDERS', fromPartnerId: globex },
  },
  grammar: { id: I.grammar[1] },
  mapping: { id: I.mapping[0] },
  codeList: { id: I.codeList[0] },
  artifacts: { filter: { from, to } },
  artifact: { id: I.artifact[2] },
  trace: { artifactId: I.artifact[2] },
  run: { id: I.run[0] },
  stats: { from, to, bucket: 'HOUR' },
  webhookDeliveries: { subscriptionId: I.webhook[0] },
  invitationPreview: { token: MOCK_INVITATION_TOKEN },
  usages: { kind: 'CHANNEL', id: I.channel[1] },
  signInOptions: { email: 'otto@acme.example' },
};

/** Valid arguments for every mutation, in an order that also works against one shared world. */
const MUTATION_ARGS: Record<string, Record<string, unknown>> = {
  upsertPartner: {
    input: {
      code: 'NEW',
      name: 'New partner',
      identifiers: [{ standard: 'x12', qualifier: 'ZZ', value: 'NEW' }],
    },
  },
  deletePartner: { id: initech },
  upsertPartnerGroup: { input: { code: 'G2', name: 'Group two', memberIds: [globex] } },
  upsertEnvelopeProfile: {
    input: { partnerId: globex, editype: 'X12', settings: { editype: 'x12' } },
  },
  upsertChannel: {
    input: {
      code: 'FTP-OUT',
      name: 'FTP out',
      direction: 'OUT',
      type: 'ftp',
      settings: { host: 'ftp.example.com' },
    },
  },
  setChannelSecret: { channelId: I.channel[1], secret: { token: 'not-a-real-secret' } },
  testChannel: { id: I.channel[0] },
  upsertRoute: {
    input: {
      code: 'R2',
      name: 'Route two',
      mode: 'PASSTHROUGH',
      inbound: [{ channelId: I.channel[1], unknownPartnerPolicy: 'ACCEPT', seq: 0 }],
      outbound: [{ channelId: I.channel[2], mergePolicy: { kind: 'none' }, seq: 0 }],
    },
  },
  dryRunRoute: { routeId: I.route[0], uploadKey: sampleKey },
  upsertTranslationRule: {
    input: { fromEditype: 'EDIFACT', fromMessageType: 'INVOIC', mappingId: I.mapping[0] },
  },
  saveGrammarDraft: { input: { editype: 'X12', messageType: '850', body: { segments: [] } } },
  publishGrammar: { id: I.grammar[1] },
  parseSample: { grammarId: I.grammar[0], uploadKey: sampleKey },
  saveMappingDraft: {
    input: {
      mappingId: I.mapping[0],
      code: 'ORDERS-850',
      name: 'ORDERS to 850',
      fromEditype: 'EDIFACT',
      fromMessageType: 'ORDERS',
      toEditype: 'X12',
      toMessageType: '850',
      source: 'export default (doc) => doc;',
    },
  },
  upsertMappingTestCase: {
    input: { mappingId: I.mapping[0], name: 'Second case', ctxFixture: {} },
  },
  testMapping: { mappingId: I.mapping[0], draft: true },
  publishMapping: { mappingId: I.mapping[0], notes: 'Second release' },
  upsertCodeList: {
    input: {
      code: 'CUR',
      name: 'Currencies',
      columns: ['iso'],
      entries: [{ key: 'EUR', values: { iso: 'EUR' } }],
    },
  },
  importCodeListCsv: { codeListId: I.codeList[0], uploadKey: csvKey, mode: 'MERGE' },
  resetCounter: { key: counterKey, value: 1, confirm: counterKey },
  createUpload: { purpose: 'INBOUND', filename: 'orders.edi' },
  submitInbound: { channelId: I.channel[1], uploadKey: inboundKey },
  runRoute: { routeId: I.route[0] },
  retryArtifacts: { ids: [I.artifact[5]] },
  reprocessArtifacts: { ids: [I.artifact[1]] },
  resendArtifacts: { ids: [I.artifact[4]], channelId: I.channel[2] },
  discardArtifacts: { ids: [I.artifact[5]], reason: 'Duplicate file' },
  exportConfig: { scope: { all: true } },
  previewConfigImport: { uploadKey: bundleKey },
  applyConfigImport: {
    uploadKey: bundleKey,
    expectedDiffHash: mockImportPreview(bundleKey).diffHash,
  },
  inviteUser: { email: 'otto@acme.example', role: 'VIEWER' },
  // CR-090 (WP-807): cleared before setRole, which would refuse to promote a scoped member.
  setMemberScope: { userId: I.user[1], scope: null },
  setRole: { userId: I.user[1], role: 'DEVELOPER' },
  createApiKey: { name: 'CLI', scopes: ['viewer'] },
  revokeApiKey: { id: I.apiKey[0] },
  // CR-087 (WP-803): Otto is not the last admin, so the stub admin's call succeeds.
  removeMember: { userId: I.user[1] },
  // CR-089 (WP-804): resend before revoke, so both find the pending fixture invitation.
  resendInvitation: { id: I.invitation[0] },
  revokeInvitation: { id: I.invitation[0] },
  acceptInvitation: { token: MOCK_INVITATION_TOKEN },
  // CR-091 (WP-809): the provider first, then a domain claimed and verified, removed last.
  setTenantIdentityProvider: {
    input: { type: 'SAML', url: 'https://idp.acme.example/saml/metadata' },
  },
  setTenantIdentityProviderEnabled: { enabled: true },
  claimEmailDomain: { domain: 'acme.example' },
  verifyEmailDomain: { domain: 'acme.example' },
  removeTenantIdentityProvider: {},
  // CR-041: turning it off needs no MFA session, so the stub principal's call succeeds.
  setTenantMfaRequired: { required: false },
  // CR-094: turned off, so the mock world keeps MCP payload access off.
  setTenantMcpPayloadAccess: { enabled: false },
  // CR-042: the fixture tenant's webhook rule is kept, so the webhook mutation finds it.
  setAlertRules: {
    rules: [
      {
        name: 'Channel auth',
        errorCodes: ['CHANNEL_AUTH'],
        notifyKind: 'EMAIL',
        emailTo: ['ops@acme.example'],
      },
      { name: 'Overdue acks', ackOverdue: true, notifyKind: 'WEBHOOK' },
    ],
  },
  setAlertRuleWebhook: { name: 'Overdue acks', url: 'https://hooks.example.com/mock' },
  // CR-092: the fixture subscription is deleted last.
  upsertWebhookSubscription: { input: { name: 'ERP events', events: ['SENT', 'FAILED'] } },
  setWebhookUrl: { id: I.webhook[0], url: 'https://erp.example.com/hooks' },
  rotateWebhookSecret: { id: I.webhook[0] },
  sendTestWebhook: { id: I.webhook[0] },
  deleteWebhookSubscription: { id: I.webhook[0] },
  // CR-087 (WP-822): a code list no mapping names archives, then comes back.
  archiveConfigItem: { kind: 'CODE_LIST', id: I.codeList[0] },
  restoreConfigItem: { kind: 'CODE_LIST', id: I.codeList[0] },
};

const MAX_DEPTH = 2;

/** Every field without required arguments, recursing into objects up to MAX_DEPTH. */
function selection(type: GraphQLObjectType, depth: number): string {
  const parts: string[] = [];
  for (const field of Object.values(type.getFields())) {
    if (field.args.some((a) => isNonNullType(a.type))) continue;
    const named = getNamedType(field.type);
    if (isLeafType(named)) parts.push(field.name);
    else if (isObjectType(named) && depth < MAX_DEPTH) {
      parts.push(`${field.name} ${selection(named, depth + 1)}`);
    }
  }
  return `{ ${parts.length > 0 ? parts.join(' ') : '__typename'} }`;
}

function operation(
  kind: MockOperation['kind'],
  field: GraphQLField<unknown, unknown>,
  values: Record<string, unknown>,
): MockOperation {
  const args = field.args.filter((a) => a.name in values || isNonNullType(a.type));
  const missing = args.filter((a) => !(a.name in values)).map((a) => a.name);
  if (missing.length > 0) {
    throw new TypeError(`No mock value for ${field.name}(${missing.join(', ')})`);
  }
  const defs = args.map((a) => `$${a.name}: ${String(a.type)}`).join(', ');
  const call = args.map((a) => `${a.name}: $${a.name}`).join(', ');
  const named = getNamedType(field.type);
  const sel = isObjectType(named) ? ` ${selection(named, 1)}` : '';
  const head = `${kind} ${field.name}${defs ? `(${defs})` : ''}`;
  const document = `${head} { ${field.name}${call ? `(${call})` : ''}${sel} }`;
  return { kind, field: field.name, document, variables: values };
}

/**
 * One operation per query and mutation field, with valid fixture arguments (WP-008 AC6
 * to AC8). Mutations come in an order that also works when they share one world.
 */
export function mockOperations(schema: GraphQLSchema): MockOperation[] {
  const queries = Object.values(schema.getQueryType()?.getFields() ?? {}).map((f) =>
    operation('query', f, QUERY_ARGS[f.name] ?? {}),
  );
  const fields = schema.getMutationType()?.getFields() ?? {};
  const names = [
    ...Object.keys(MUTATION_ARGS).filter((name) => name in fields),
    ...Object.keys(fields).filter((name) => !(name in MUTATION_ARGS)),
  ];
  const mutations = names.map((name) =>
    operation(
      'mutation',
      fields[name] as GraphQLField<unknown, unknown>,
      MUTATION_ARGS[name] ?? {},
    ),
  );
  return [...queries, ...mutations];
}
