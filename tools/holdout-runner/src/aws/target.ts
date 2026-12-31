import type { As2TwinTransfer, LambdaInvoke } from '@spur/adapters-aws';
import { SystemClock } from '@spur/adapters-local';
import type { S3ClientFactory } from '@spur/channels';
import type { Clock } from '@spur/ports';
import { z } from 'zod';
import { REQUEST_TIMEOUT_MS } from '../abort.ts';
import type { TwinValues } from '../bindings.ts';
import { PERSISTED, ROLE_KEY } from '../documents.ts';
import { createApiClient, type Fetch, refuseErrors, userErrors } from '../local/api.ts';
import { s3ArchiveStore } from '../local/archives.ts';
import { createLocalTarget, type ScenarioTenant } from '../local/target.ts';
import { createFtpDriver } from '../local/twins/ftp.ts';
import { httpTwinDrivers } from '../local/twins/http.ts';
import type { TwinDrivers } from '../local/twins/index.ts';
import { createMailboxDriver } from '../local/twins/mailbox.ts';
import { createS3Driver } from '../local/twins/s3.ts';
import { createSftpDriver } from '../local/twins/sftp.ts';
import { createSmtpDriver } from '../local/twins/smtp.ts';
import { type Role, SetupError, type Target } from '../target.ts';
import { apiArtifacts } from './artifacts.ts';
import { agreementLock, createAwsAs2Driver } from './as2.ts';
import { tenantCloser } from './cleanup.ts';
import type { AwsTargetConfig } from './config.ts';
import { apiChannelHealth, apiRuns } from './reads.ts';
import { secretFrom } from './secrets.ts';
import { tenantCreator } from './tenant.ts';

// `--target aws` (WP-608d): scenarios against a deployed staging environment. It runs the local
// target's code paths (the target is an interface) on remote parts: each scenario's tenant comes
// from create-tenant through the operator invoke (Q-698), the bundle is imported and channels
// bound through GraphQL with the tenant's key as persisted documents, artifacts are read through
// `artifacts`, `artifact` and `trace` only (REQ-API-011), and the twins are those the target
// config names. No worker, database or queue of staging is touched. Staging's own worker serves
// every tenant; the offline proof stands one in with `serveTenant` (Q-690).

export interface AwsTargetOptions {
  config: AwsTargetConfig;
  /** The operator invoke of the migrate function: one attempt, the operator's credentials. */
  invoke: LambdaInvoke;
  fetch?: Fetch;
  /** Default the system clock. */
  clock?: Clock;
  /** Twin drivers by channel type; default those the config names (`awsTwinDrivers`). */
  twins?: TwinDrivers;
  /**
   * The offline stand-in of staging's worker (tests): started for each scenario tenant once its
   * configuration is applied, stopped when the scenario ends. Staging needs none.
   */
  serveTenant?: (tenantId: string) => Promise<{ stop(): Promise<void> }>;
  /** A new tenant slug per scenario; default `newSlug`. */
  slug?: () => string;
  /** How long an applied import may run. Default 60 s. */
  applyTimeoutMs?: number;
  /** WP-608j: the bound of each API request, its body included. Default 30 s. */
  requestTimeoutMs?: number;
  /** Where `{ env }` secret references are read (WP-608f). Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The checkout secret files must stay out of; default the runner's own. */
  checkout?: string;
  /**
   * The S3 client of the `s3` twin and the archive reads (WP-608g): `createAwsS3ClientFactory`
   * of `@spur/adapters-aws` on the operator's default credential chain; tests pass one for the
   * local S3 server. Without it, an `s3` channel or an archive read fails the scenario.
   */
  s3ClientFactory?: S3ClientFactory;
  /**
   * The Transfer Family helper of the `as2` twin (WP-608h): `createAs2TwinTransfer` of
   * `@spur/adapters-aws` with the operator's credentials; tests pass a fake. Without it, an `as2`
   * channel fails the scenario.
   */
  as2Transfer?: As2TwinTransfer;
}

/** The Transfer helper of a target built without one: every use fails the scenario. */
const noTransfer = (): never => {
  throw new SetupError('the aws target has no Transfer Family client');
};
const noAs2Transfer: As2TwinTransfer = {
  startTransfer: noTransfer,
  createAgreement: noTransfer,
  deleteAgreement: noTransfer,
};

/** The S3 client of a target built without one: every use fails the scenario, naming why. */
const noS3Client: S3ClientFactory = () => {
  throw new SetupError('the aws target has no S3 client');
};

/**
 * The CR-065 twin token values of the config by channel type (WP-608f deliverable 4): host and
 * port where the product reaches each twin (the bundle's when absent, Q-520), where the runner
 * does (Q-881), the account, host keys and CA, and the password as a secret reference.
 */
export function awsTwinValues(
  config: AwsTargetConfig,
  env: Readonly<Record<string, string | undefined>>,
  checkout?: string,
): Record<string, TwinValues> {
  const out: Record<string, TwinValues> = {};
  const entry = (type: 'sftp' | 'ftp' | 'ftps' | 'smtp' | 'mailbox'): TwinValues | undefined => {
    const t = config.twins[type];
    if (t === undefined) return undefined;
    return {
      host: t.host,
      port: t.port,
      runnerHost: t.runnerHost,
      runnerPort: t.runnerPort,
      user: t.username,
      hostKeys: 'hostKeys' in t ? t.hostKeys : undefined,
      ca: 'caCertificate' in t ? t.caCertificate : undefined,
      password:
        t.password === undefined
          ? undefined
          : secretFrom(`twins.${type}.password`, t.password, env, checkout),
    };
  };
  for (const type of ['sftp', 'ftp', 'ftps', 'smtp'] as const) {
    const values = entry(type);
    if (values !== undefined) out[type] = values;
  }
  // WP-608g: the twin bucket and region of `s3` channels (CR-065 section 1); WP-608i: the twin
  // principal's keys as references (CR-065 Amendment 1).
  const s3 = config.twins.s3;
  if (s3 !== undefined) {
    const key = (field: 'accessKeyId' | 'secretAccessKey') => {
      const ref = s3[field];
      return ref === undefined ? undefined : secretFrom(`twins.s3.${field}`, ref, env, checkout);
    };
    out.s3 = {
      bucket: s3.bucket,
      region: s3.region,
      accessKeyId: key('accessKeyId'),
      secretAccessKey: key('secretAccessKey'),
    };
  }
  // WP-608h: the `as2` ids (CR-065 section 1); the agreement is made per scenario.
  const as2 = config.twins.as2;
  if (as2 !== undefined) {
    out.as2 = { connectorId: as2.spurConnectorId, serverId: as2.serverId, agreements: true };
  }
  const mailbox = entry('mailbox');
  if (mailbox !== undefined) {
    out.imap = mailbox;
    out.pop3 = { ...mailbox, port: config.twins.mailbox?.pop3Port };
  }
  return out;
}

/** The twin drivers of the kinds the config names, at its endpoints. */
export function awsTwinDrivers(
  config: AwsTargetConfig,
  fetchFn?: Fetch,
  s3ClientFactory: S3ClientFactory = noS3Client,
  as2Transfer: As2TwinTransfer = noAs2Transfer,
): TwinDrivers {
  const { sftp, ftp, ftps, http, smtp, mailbox, s3, as2 } = config.twins;
  const lock = agreementLock();
  const box = mailbox === undefined ? undefined : { greenmailImaps: mailbox.imaps };
  return {
    ...(sftp === undefined ? {} : { sftp: () => createSftpDriver() }),
    ...(ftp === undefined ? {} : { ftp: () => createFtpDriver() }),
    ...(ftps === undefined ? {} : { ftps: () => createFtpDriver() }),
    ...(http === undefined
      ? {}
      : httpTwinDrivers({
          twinUrl: http.url,
          ...(fetchFn === undefined ? {} : { fetch: fetchFn }),
        })),
    ...(smtp === undefined ? {} : { smtp: () => createSmtpDriver({ apiUrl: smtp.apiUrl }) }),
    // CR-065 section 3: the twin bucket with the operator's credentials, scenario keys only.
    ...(s3 === undefined
      ? {}
      : {
          s3: (context) =>
            createS3Driver({
              clientFactory: s3ClientFactory,
              remote: { bucket: s3.bucket, region: s3.region, scenario: context?.scenario ?? '' },
            }),
        }),
    // CR-065 section 3: the AS2 partner twin in Transfer Family (WP-608h).
    ...(as2 === undefined
      ? {}
      : {
          as2: (context) =>
            createAwsAs2Driver(
              { config: as2, transfer: as2Transfer, clientFactory: s3ClientFactory, lock },
              context,
            ),
        }),
    ...(box === undefined
      ? {}
      : {
          imap: (context) => createMailboxDriver(box, context),
          pop3: (context) => createMailboxDriver(box, context),
        }),
  };
}

/**
 * CR-065 Amendment 1 "Production guard": the `s3` twin key must be the twin principal's, never a
 * temporary key (which needs a session token a channel cannot store) nor the operator's own.
 */
export const s3KeyIdGuard =
  (env: Readonly<Record<string, string | undefined>>) =>
  (accessKeyId: string): string | undefined => {
    const operator = env.AWS_ACCESS_KEY_ID;
    return accessKeyId.startsWith('ASIA') ||
      (operator !== undefined && operator !== '' && accessKeyId === operator)
      ? "twins.s3.accessKeyId: must be the twin principal's key, not temporary or the operator's"
      : undefined;
  };

const roleKeySchema = z.object({
  createApiKey: z.object({ secret: z.string().nullish(), errors: userErrors }),
});

export function createAwsTarget(options: AwsTargetOptions): Target {
  const { config } = options;
  const fetchFn = options.fetch ?? fetch;
  const clock = options.clock ?? new SystemClock();
  const twinValues = awsTwinValues(config, options.env ?? process.env, options.checkout);
  const create = tenantCreator({
    invoke: options.invoke,
    functionName: config.migrate.functionName,
    runnerEmail: config.runnerEmail,
    ...(options.slug === undefined ? {} : { slug: options.slug }),
  });
  /** The admin key of each open scenario tenant, for its artifact reads. Never printed. */
  const keys = new Map<string, string>();
  const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  /**
   * WP-608j: every request is bounded; a session's reads also end on its `signal`. The clean-up's
   * client has no signal, so an interrupt still closes the tenant down (REQ-SEC-005, Q-883).
   */
  const client = (key: string, signal?: AbortSignal) =>
    createApiClient(config.apiUrl, key, fetchFn, PERSISTED, { timeoutMs, signal });

  const createTenant = async (name: string): Promise<ScenarioTenant> => {
    const { tenantId, key, slug } = await create(name);
    keys.set(tenantId, key);
    const made = new Map<string, Promise<string>>();
    return {
      tenantId,
      key,
      slug,
      // CR-037 section 9: a key per role below admin, made by the admin on first use; Q-071 caps
      // it at that role. create-tenant makes the admin's key only (Q-833).
      roleKey(role: Exclude<Role, 'admin'>) {
        let pending = made.get(role);
        if (pending === undefined) {
          pending = client(key)
            .request(ROLE_KEY, { name: `Holdout runner (${role})`, scopes: [role] }, roleKeySchema)
            .then(({ createApiKey }) => {
              refuseErrors(`createApiKey for ${role}`, createApiKey.errors);
              if (createApiKey.secret == null) {
                throw new SetupError(`createApiKey for ${role} returned no key`);
              }
              return createApiKey.secret;
            });
          made.set(role, pending);
        }
        return pending;
      },
    };
  };

  const s3Client = options.s3ClientFactory ?? noS3Client;
  const local = createLocalTarget({
    kind: 'aws',
    persisted: PERSISTED,
    fetch: fetchFn,
    clock,
    twins: options.twins ?? awsTwinDrivers(config, options.fetch, s3Client, options.as2Transfer),
    // CR-065 decision point 3: the payload bucket, read-only with the operator's credentials;
    // the session limits every key to the scenario tenant's archive prefix of the channel.
    ...(config.archives === undefined
      ? {}
      : {
          archives: s3ArchiveStore(
            s3Client,
            { region: config.archives.region, forcePathStyle: false },
            config.archives.bucket,
          ),
        }),
    twinValues,
    // WP-837: the staging HTTP twin receives the event webhooks too, when the config names one.
    ...(config.twins.http === undefined ? {} : { webhookTwinUrl: config.twins.http.url }),
    checkS3AccessKeyId: s3KeyIdGuard(options.env ?? process.env),
    // WP-608f deliverable 5: each scenario tenant is closed down when its scenario ends.
    closeTenant: (tenant) => tenantCloser(client(tenant.key), tenant.key),
    createTenant,
    ...(options.applyTimeoutMs === undefined ? {} : { applyTimeoutMs: options.applyTimeoutMs }),
    requestTimeoutMs: timeoutMs,
    openStack: async () => ({
      apiUrl: config.apiUrl,
      apiBase: config.inboundUrl ?? new URL(config.apiUrl).origin,
      async startWorker(tenantId, reads) {
        const key = keys.get(tenantId);
        if (key === undefined) throw new SetupError('the scenario tenant has no key');
        const served = await options.serveTenant?.(tenantId);
        const startedAt = clock.now().getTime();
        const api = client(key, reads?.signal);
        return {
          artifacts: apiArtifacts(api, clock, startedAt),
          // CR-065 section 6: runs and channel health through the API, as `artifacts`.
          runs: apiRuns(api, startedAt),
          channelHealth: apiChannelHealth(api),
          async stop() {
            keys.delete(tenantId);
            await served?.stop();
          },
        };
      },
      close: async () => {},
    }),
  });
  return {
    kind: 'aws',
    ...(local.profile === undefined
      ? {}
      : {
          profile: {
            ...local.profile,
            unreadable: config.archives === undefined ? ['archives'] : [],
          },
        }),
    scrub: (text) => local.scrub?.(text) ?? text,
    // CR-065 section 2: status faults on the HTTP twin only, which need no fault proxy.
    open: ({ faultChannels: _, ...setup }) => local.open(setup),
    close: () => local.close(),
  };
}

/** The `aws` target of a checked config, with the operator invoke of WP-606b. */
export async function awsTargetFromConfig(
  config: AwsTargetConfig,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Target> {
  // Loaded here only: the CLI's usage errors need no AWS SDK.
  const { createAs2TwinTransfer, createAwsS3ClientFactory, createOperatorLambdaInvoke } =
    await import('@spur/adapters-aws');
  return createAwsTarget({
    config,
    env,
    invoke: createOperatorLambdaInvoke({ region: config.migrate.region }),
    // WP-608g: no endpoint and no static keys, so the operator's default chain signs (Q-884).
    s3ClientFactory: createAwsS3ClientFactory(),
    // WP-608h: Transfer Family with the operator's chain, in the as2 twin's region (Q-884).
    ...(config.twins.as2 === undefined
      ? {}
      : { as2Transfer: createAs2TwinTransfer({ region: config.twins.as2.region }) }),
  });
}
