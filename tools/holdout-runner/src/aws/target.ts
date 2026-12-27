import type { LambdaInvoke } from '@spur/adapters-aws';
import { SystemClock } from '@spur/adapters-local';
import type { Clock } from '@spur/ports';
import { z } from 'zod';
import type { TwinValues } from '../bindings.ts';
import { PERSISTED, ROLE_KEY } from '../documents.ts';
import { createApiClient, type Fetch, refuseErrors, userErrors } from '../local/api.ts';
import { createLocalTarget, type ScenarioTenant } from '../local/target.ts';
import { createFtpDriver } from '../local/twins/ftp.ts';
import { httpTwinDrivers } from '../local/twins/http.ts';
import type { TwinDrivers } from '../local/twins/index.ts';
import { createMailboxDriver } from '../local/twins/mailbox.ts';
import { createSftpDriver } from '../local/twins/sftp.ts';
import { createSmtpDriver } from '../local/twins/smtp.ts';
import { type Role, SetupError, type Target } from '../target.ts';
import { apiArtifacts } from './artifacts.ts';
import { tenantCloser } from './cleanup.ts';
import type { AwsTargetConfig } from './config.ts';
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
  /** Where `{ env }` secret references are read (WP-608f). Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The checkout secret files must stay out of; default the runner's own. */
  checkout?: string;
}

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
  const mailbox = entry('mailbox');
  if (mailbox !== undefined) {
    out.imap = mailbox;
    out.pop3 = { ...mailbox, port: config.twins.mailbox?.pop3Port };
  }
  return out;
}

/** The twin drivers of the kinds the config names, at its endpoints. */
export function awsTwinDrivers(config: AwsTargetConfig, fetchFn?: Fetch): TwinDrivers {
  const { sftp, ftp, ftps, http, smtp, mailbox } = config.twins;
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
    ...(box === undefined
      ? {}
      : {
          imap: (context) => createMailboxDriver(box, context),
          pop3: (context) => createMailboxDriver(box, context),
        }),
  };
}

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
  const client = (key: string) => createApiClient(config.apiUrl, key, fetchFn, PERSISTED);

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

  const local = createLocalTarget({
    kind: 'aws',
    persisted: PERSISTED,
    fetch: fetchFn,
    clock,
    twins: options.twins ?? awsTwinDrivers(config, options.fetch),
    twinValues,
    // WP-608f deliverable 5: each scenario tenant is closed down when its scenario ends.
    closeTenant: (tenant) => tenantCloser(client(tenant.key), tenant.key),
    createTenant,
    ...(options.applyTimeoutMs === undefined ? {} : { applyTimeoutMs: options.applyTimeoutMs }),
    openStack: async () => ({
      apiUrl: config.apiUrl,
      apiBase: config.inboundUrl ?? new URL(config.apiUrl).origin,
      async startWorker(tenantId) {
        const key = keys.get(tenantId);
        if (key === undefined) throw new SetupError('the scenario tenant has no key');
        const served = await options.serveTenant?.(tenantId);
        return {
          artifacts: apiArtifacts(client(key), clock, clock.now().getTime()),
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
    ...(local.profile === undefined ? {} : { profile: local.profile }),
    scrub: (text) => local.scrub?.(text) ?? text,
    // CR-037 decision point 5: staging has no faults, so no fault proxy is started for them.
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
  const { createOperatorLambdaInvoke } = await import('@spur/adapters-aws');
  return createAwsTarget({
    config,
    env,
    invoke: createOperatorLambdaInvoke({ region: config.migrate.region }),
  });
}
