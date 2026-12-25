import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrapBucket, createLocalS3Client, parseLocalStackEnv } from '@spur/adapters-aws';
import {
  createDbClient,
  type DbClient,
  DEMO_IDS,
  generateApiKeyFor,
  hashApiKey,
  SEED_IDS,
  seed,
  seedDemoRoute,
  withTenant,
} from '@spur/db';
import { apiKey } from '@spur/db/schema';
import { parseGrammar } from '@spur/grammar';
import { demoRouteInput } from '@spur/worker/local';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { composeElasticMqImage } from '../../../packages/adapters-aws/test/global-setup.ts';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { main } from '../src/cli.ts';
import type { WorkerLogLine } from '../src/local/child.ts';
import { inProcessApi, localStackParts, localTwinsFromEnv } from '../src/local/env.ts';
import {
  type ApiInstance,
  holdoutQueueNames,
  scenarioEnv,
  sqsQueues,
  stackOpener,
} from '../src/local/stack.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { tempRoot } from './helpers.ts';

// WP-314c AC1 and AC2 on the compose services (Testcontainers, random host ports), as the CLI runs
// them: each scenario on its own queues, API instance and `SPUR_RUNTIME=local` worker child
// process (WP-314k), the `s3` twin on the local S3 server and the `as2` twin on an AS2 stub root
// that the runner passes to the worker. Run as set C of the synthetic fixtures. The queues live on
// an ElasticMQ of this file's own: isolation.int.test.ts checks that no other runner queue exists.

const FIXTURES = new URL('./fixtures/synthetic/', import.meta.url);
const FIXTURES_OBSERVE = new URL('./fixtures/synthetic-observations/', import.meta.url);

let database: TestDatabase;
let owner: DbClient;
let app: DbClient;
let scratch: string;
let stubRoot: string;
let env: Record<string, string>;
let admin: ApiInstance;
let adminToken: string;
let key: string;
let elasticMq: StartedTestContainer;
let sqsEndpoint: string;

const url = (c: TestDatabase['app']) =>
  `postgres://${c.user}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${c.database}`;
const pgConfig = (c: TestDatabase['app']) => ({
  host: c.host,
  port: c.port,
  database: c.database,
  user: c.user,
  password: c.password,
});

async function adminKey(tenantId: string = SEED_IDS.tenants.acme): Promise<string> {
  const keyId = randomUUID();
  const created = generateApiKeyFor(keyId);
  await withTenant(owner.db, tenantId, (tx) =>
    tx.insert(apiKey).values({
      id: keyId,
      tenantId,
      name: 'export',
      scopes: ['admin'],
      createdBy: SEED_IDS.users.admin,
      keyHash: hashApiKey(created),
    }),
  );
  return created;
}

/** A GraphQL request to the admin API as an admin of acme; user errors fail the test. */
async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${admin.base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await response.json()) as { data: T; errors?: unknown };
  if (body.errors !== undefined) throw new Error(JSON.stringify(body.errors));
  for (const payload of Object.values(body.data as Record<string, unknown>)) {
    const errors = (payload as { errors?: unknown[] } | null)?.errors;
    if (errors !== undefined && errors.length > 0) throw new Error(JSON.stringify(errors));
  }
  return body.data;
}

/** Exports part or all of acme's configuration and reads the zip back from S3. */
async function exportBundle(scope: Record<string, unknown>): Promise<Uint8Array> {
  const data = await gql<{ exportConfig: { bundle: { downloadUrl?: string | null } } }>(
    `mutation HoldoutExport($scope: ConfigScopeInput!) {
      exportConfig(scope: $scope) { bundle { downloadUrl } errors { code } }
    }`,
    { scope },
  );
  const download = data.exportConfig.bundle.downloadUrl;
  if (download == null) throw new Error('no download url');
  return new Uint8Array(await (await fetch(download)).arrayBuffer());
}

async function upsertChannel(input: Record<string, unknown>): Promise<string> {
  const data = await gql<{ upsertChannel: { channel: { id: string } } }>(
    `mutation HoldoutChannel($input: ChannelInput!) {
      upsertChannel(input: $input) { channel { id } errors { code field } }
    }`,
    { input },
  );
  return data.upsertChannel.channel.id;
}

beforeAll(async () => {
  database = await migratedDatabase();
  owner = createDbClient(pgConfig(database.owner));
  app = createDbClient(pgConfig(database.app));
  await seed(owner.db);
  scratch = await mkdtemp(join(tmpdir(), 'spur-holdout-twins-'));
  stubRoot = join(scratch, 'as2');
  await mkdir(stubRoot);
  elasticMq = await new GenericContainer(composeElasticMqImage())
    .withExposedPorts(9324)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
  sqsEndpoint = `http://${elasticMq.getHost()}:${elasticMq.getMappedPort(9324)}`;
  const id = randomUUID();
  const credentials = inject('s3Credentials');
  env = {
    PATH: process.env.PATH ?? '',
    SPUR_RUNTIME: 'local',
    SPUR_DATABASE_URL: url(database.app),
    SPUR_AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    SPUR_AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    SPUR_S3_ENDPOINT: inject('s3Endpoint'),
    SPUR_S3_BUCKET: `b-${id}`,
    SPUR_SQS_ENDPOINT: sqsEndpoint,
    SPUR_SQS_WAIT_SECONDS: '1',
    SPUR_QUEUE_VISIBILITY_SECONDS: '5',
    SPUR_DYNAMODB_ENDPOINT: inject('dynamoEndpoint'),
    SPUR_DYNAMODB_TABLE: `t-${id}`,
    SPUR_OPENSEARCH_URL: inject('opensearchUrl'),
    SPUR_SECRETS_FILE: join(scratch, 'secrets.env'),
    SPUR_AS2_STUB_DIR: stubRoot,
    SPUR_WATCH_STABLE_MS: '100',
    SPUR_WATCH_RESCAN_MS: '300',
  };
  adminToken = `admin-${id.slice(0, 8)}`;
  admin = await inProcessApi(scenarioEnv(env, adminToken));
  key = await adminKey();
  await seedDemoRoute(app.db, await demoRouteInput(join(scratch, 'demo')));
});

afterAll(async () => {
  await admin?.close();
  await sqsQueues(sqsEndpoint)
    .delete(holdoutQueueNames(adminToken))
    .catch(() => {});
  await elasticMq?.stop();
  await owner?.close();
  await app?.close();
  if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
});

/** Runs set C of `root` with the CLI on the real stack parts, as `localTargetFromEnv` builds it. */
async function runSetC(root: string) {
  // The worker's log lines, events and codes only, shown when the scenario fails.
  const lines: string[] = [];
  const keep = (l: WorkerLogLine) =>
    lines.push(`${l.level} ${l.event} ${String(l.code ?? l.errorCode ?? '')}`);
  const twins = localTwinsFromEnv(env, stubRoot);
  const target = createLocalTarget({
    db: app.db,
    openStack: stackOpener(env, localStackParts(sqsEndpoint, keep)),
    twins: twins.twins,
  });
  const out: string[] = [];
  const reportFile = join(await tempRoot(), 'report.json');
  try {
    const code = await main(['run', '--scenarios', root, '--set', 'C', '--report', reportFile], {
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      target: async () => target,
    });
    if (code === 2) throw new Error(out.join(''));
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    if (report.sets[0]?.passed !== report.sets[0]?.total) {
      console.error(`worker log (${lines.length} lines):\n${lines.join('\n')}`);
    }
    return { code, report, printed: out.join('') + JSON.stringify(report) };
  } finally {
    await target.close();
    twins.close();
  }
}

describe('WP-314c holdout runner on the s3 and as2 twins', () => {
  it('REQ-CH-002 AC1 a synthetic scenario with an s3 inbound channel on a cron schedule and an s3 outbound channel passes on the local S3 server', async () => {
    const partner = `holdout-partner-${randomUUID().slice(0, 8)}`;
    const s3 = createLocalS3Client(parseLocalStackEnv(env));
    try {
      await bootstrapBucket(s3, partner);
    } finally {
      s3.destroy();
    }
    const connection = { bucket: partner, endpoint: env.SPUR_S3_ENDPOINT, forcePathStyle: true };
    await upsertChannel({
      id: DEMO_IDS.channels.in,
      code: 'demo-in',
      name: 'demo-in',
      direction: 'IN',
      type: 's3',
      settings: { ...connection, prefix: 'in/', minAgeSeconds: 0, postAction: 'delete' },
      // node-cron's optional seconds field: a poll every second (Q-336: the bundle's schedule).
      scheduleCron: '* * * * * *',
    });
    await upsertChannel({
      id: DEMO_IDS.channels.out,
      code: 'demo-out',
      name: 'demo-out',
      direction: 'OUT',
      type: 's3',
      settings: { ...connection, keyPrefix: 'out/' },
    });

    const root = await tempRoot();
    await cp(new URL('sets/C/orders-s3/', FIXTURES), join(root, 'sets', 'C', 'orders-s3'), {
      recursive: true,
    });
    const folder = join(root, 'sets', 'C', 'orders-s3');
    await writeFile(join(folder, 'bundle.zip'), await exportBundle({ all: true }));
    const manifestFile = join(folder, 'scenario.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    // The worker's channels sign with the scenario's secrets; the twin uses the stack's own.
    for (const code of Object.keys(manifest.secrets)) {
      manifest.secrets[code] = inject('s3Credentials');
    }
    await writeFile(manifestFile, JSON.stringify(manifest));

    const { code, report, printed } = await runSetC(root);
    expect(report.sets[0]).toMatchObject({ set: 'C', total: 1, passed: 1, failures: [] });
    expect(code).toBe(0);
    for (const leak of [inject('s3Credentials').secretAccessKey, partner, env.SPUR_S3_ENDPOINT]) {
      expect(printed).not.toContain(leak);
    }
  });

  it('REQ-CH-010 REQ-ACK-005 AC2 an X12 file dropped into an as2 inbound channel is found on the as2 outbound channel, and its outbound file artifact is sent; WP-314h AC1 with one AS2_MDN info event', async () => {
    // The fictional X12 sample, translated to the XML sample order by the WP-207 sample mapping,
    // on a route between two `as2` channels on the stub (the BigBox persona's path, section 17).
    const grammarIds: string[] = [];
    for (const [editype, path] of [
      ['X12', 'x12/ZZ_DEMO_ORDER.sample.yaml'],
      ['XML', 'xml/acme_order_v1.sample.yaml'],
    ] as const) {
      const text = await readFile(
        new URL(import.meta.resolve(`@spur/grammar-packs/samples/${path}`)),
        'utf8',
      );
      const body = parseGrammar(text, 'yaml');
      const saved = await gql<{ saveGrammarDraft: { grammar: { id: string } } }>(
        `mutation HoldoutGrammar($input: GrammarInput!) {
          saveGrammarDraft(input: $input) { grammar { id } errors { code field } }
        }`,
        { input: { editype, messageType: body.messageType, body } },
      );
      const id = saved.saveGrammarDraft.grammar.id;
      await gql(
        'mutation HoldoutPublish($id: ID!) { publishGrammar(id: $id) { errors { code field } } }',
        { id },
      );
      grammarIds.push(id);
    }
    const source = await readFile(
      new URL(
        '../../../packages/test-fixtures/mappings/samples/x12-demo-to-xml/mapping.ts',
        import.meta.url,
      ),
      'utf8',
    );
    const draft = await gql<{ saveMappingDraft: { mapping: { id: string } } }>(
      `mutation HoldoutMapping($input: MappingDraftInput!) {
        saveMappingDraft(input: $input) { mapping { id } errors { code field } }
      }`,
      {
        input: {
          code: 'BIGBOX-XML',
          name: 'BigBox demo order to XML',
          fromEditype: 'X12',
          fromMessageType: 'ZZ_DEMO_ORDER',
          toEditype: 'XML',
          toMessageType: 'acme_order_v1',
          source,
        },
      },
    );
    const mappingId = draft.saveMappingDraft.mapping.id;
    await gql(
      `mutation HoldoutPublishMapping($id: ID!) {
        publishMapping(mappingId: $id, overrideReason: "holdout runner test") { errors { code field } }
      }`,
      { id: mappingId },
    );
    const rule = await gql<{ upsertTranslationRule: { translationRule: { id: string } } }>(
      `mutation HoldoutRule($input: TranslationRuleInput!) {
        upsertTranslationRule(input: $input) { translationRule { id } errors { code field } }
      }`,
      { input: { fromEditype: 'X12', fromMessageType: 'ZZ_DEMO_ORDER', mappingId } },
    );
    const profiles = {
      localProfileId: 'p-0123456789abcdef0',
      partnerProfileId: 'p-0123456789abcdef1',
    };
    const connectorId = 'c-0123456789abcdef0';
    const inId = await upsertChannel({
      code: 'bigbox-in',
      name: 'bigbox-in',
      direction: 'IN',
      type: 'as2',
      settings: {
        agreementId: 'a-0123456789abcdef0',
        serverId: 's-0123456789abcdef0',
        ...profiles,
        minAgeSeconds: 0,
        postAction: 'delete',
      },
    });
    const outId = await upsertChannel({
      code: 'bigbox-out',
      name: 'bigbox-out',
      direction: 'OUT',
      type: 'as2',
      settings: { connectorId, ...profiles },
    });
    const route = await gql<{ upsertRoute: { route: { id: string } } }>(
      `mutation HoldoutRoute($input: RouteInput!) {
        upsertRoute(input: $input) { route { id } errors { code field message } }
      }`,
      {
        input: {
          code: 'BIGBOX-AS2',
          name: 'BigBox through the AS2 stub, demo order to XML',
          mode: 'TRANSLATE',
          inbound: [{ channelId: inId, editype: 'X12', unknownPartnerPolicy: 'ACCEPT', seq: 1 }],
          outbound: [{ channelId: outId, mergePolicy: { kind: 'none' }, seq: 1 }],
        },
      },
    );

    const root = await tempRoot();
    const folder = join(root, 'sets', 'C', 'bigbox-as2');
    await cp(new URL('sets/C/bigbox-as2/', FIXTURES), folder, { recursive: true });
    // WP-314h AC1: the same route, checked for the AS2_MDN info event of the stub's positive MDN.
    const mdnFolder = join(root, 'sets', 'C', 'bigbox-as2-mdn');
    await cp(new URL('sets/C/bigbox-as2-mdn/', FIXTURES_OBSERVE), mdnFolder, { recursive: true });
    const bundle = await exportBundle({
      routeIds: [route.upsertRoute.route.id],
      channelIds: [inId, outId],
      // The sample's ISA names acme's seeded X12 identifiers of BigBox and of itself.
      partnerIds: [SEED_IDS.partners.acme.bigbox, SEED_IDS.partners.acme.self],
      grammarIds,
      mappingIds: [mappingId],
      ruleIds: [rule.upsertTranslationRule.translationRule.id],
    });
    await writeFile(join(folder, 'bundle.zip'), bundle);
    await writeFile(join(mdnFolder, 'bundle.zip'), bundle);

    const { code, report } = await runSetC(root);
    if (report.sets[0]?.passed !== 2) console.error(JSON.stringify(report.sets[0]?.failures));
    expect(report.sets[0]).toMatchObject({ set: 'C', total: 2, passed: 2, failures: [] });
    expect(code).toBe(0);
    // The scenario's transfer and its tenant's inbox are removed at the end.
    expect(await readdir(join(stubRoot, 'outbox', connectorId))).toEqual([]);
    expect(await readdir(join(stubRoot, 'inbox'))).toEqual([]);
  });
});
