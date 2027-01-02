import type { ChannelRegistry, ChannelTestResult, DestinationPolicy } from '@spur/channels';
import {
  createApiKeysRepository,
  createArchiveRepository,
  createAuditRepository,
  createBundlesRepository,
  createChannelsRepository,
  createCodeListsRepository,
  createGrammarsRepository,
  createIdentityProvidersRepository,
  createInvitationsRepository,
  createMappingsRepository,
  createMembersRepository,
  createPartnersRepository,
  createRoutesRepository,
  createRulesRepository,
  type Database,
} from '@spur/db';
import type { CronScheduler } from '@spur/domain';
import { createRunFunctions } from '@spur/engine';
import type { BaseLogger, Principal, Sources } from '@spur/graphql';
import type {
  BlobStore,
  Clock,
  CompiledChannel,
  ConfigSnapshots,
  IdentityProviderAdmin,
  Mailer,
  ScriptRuntime,
  SearchIndex,
  SecretStore,
  TrackingStore,
} from '@spur/ports';
import { createQuickJsRuntime } from '@spur/script-runtime';
import { dbAuditWriter } from '../audit.ts';
import { databaseAdminSource } from './admin.ts';
import { databaseAlertRulesSource } from './alerts.ts';
import { databaseArchiveSource } from './archive.ts';
import {
  type ImportExecutor,
  type ImportRunner,
  inlineImportRunner,
} from './bundle-import-runner.ts';
import { type BundlesDeps, databaseBundlesSource, executeImport } from './bundles.ts';
import { databaseChannelsSource } from './channels.ts';
import { databaseCodeListsSource, tenantCodeLists } from './code-lists.ts';
import { configPublisher } from './config-shared.ts';
import { trackingCountersSource } from './counters.ts';
import { routeDryRun } from './dry-run.ts';
import { databaseGrammarsSource } from './grammars.ts';
import {
  databaseIdentityProvidersSource,
  systemTxtResolver,
  type TxtResolver,
} from './identity-providers.ts';
import { databaseInvitationsSource } from './invitations.ts';
import { databaseMappingsSource, databaseMappingTestsSource } from './mappings.ts';
import {
  type ActionDeps,
  engineActionsSource,
  searchStatsSource,
  trackingRunsSource,
} from './monitoring.ts';
import { databasePartnersSource } from './partners.ts';
import { databaseRoutesSource } from './routes.ts';
import { databaseRulesSource } from './rules.ts';
import { type ScheduleSync, syncingSnapshots } from './schedules.ts';
import { databaseWebhooksSource } from './webhooks.ts';

/**
 * The areas that read and write the real stores, per request principal (WP-505: members, keys,
 * audit and counters; WP-522: config bundles; WP-503: grammars, mappings and code lists;
 * WP-502: partners and channels; WP-502b: routes and translation rules; WP-504: artifacts, runs
 * and statistics). Areas left out stay on the mock world until their work package lands.
 */
export interface RealSourcesDeps {
  db: Database;
  tracking: TrackingStore;
  blobs: Pick<BlobStore, 'put' | 'presignGet' | 'get' | 'delete'>;
  /** Artifact lists and dashboard statistics (WP-504, REQ-API-011). */
  search: Pick<SearchIndex, 'query' | 'aggregate'>;
  /** Config snapshots an applied import publishes to (WP-012). */
  snapshots: ConfigSnapshots;
  clock: Clock;
  /** `SPUR_ENV`, recorded on exported bundles; `local` when absent. */
  sourceEnv?: string;
  /** The mapping test bench's sandbox; a QuickJS runtime when absent (WP-202). */
  runtime?: ScriptRuntime;
  /** Invitation emails (WP-804, CR-089). */
  mailer: Mailer;
  /**
   * The console's base URL for invitation links (WP-804); absent or null refuses invitations to
   * new emails, as no link can be built.
   */
  consoleUrl?: string | null;
  /**
   * Tenant identity providers (WP-809, CR-091): Cognito under `aws`, memory otherwise. Absent or
   * null refuses every provider change with a UserError.
   */
  identityProviders?: IdentityProviderAdmin | null;
  /** DNS TXT lookups for domain verification; the system resolver when absent (tests inject). */
  resolveTxt?: TxtResolver;
  /** WP-810: `.test` domains verify without DNS (runtimes `local` and `memory` only). */
  stubTestDomains?: boolean;
  /** Channel secrets (REQ-CH-004), alert webhook URLs (CR-042) and event webhooks (CR-092). */
  secrets: SecretStore;
  /** Set under runtime `aws`: alert and event webhook URLs must be `https` (CR-042, CR-092). */
  httpsWebhooksOnly?: boolean;
  /** Channel types: settings schemas, secret fields and connection tests (WP-401). */
  channelRegistry: ChannelRegistry;
  /**
   * The destination policy the channel registry was built with (REQ-SEC-012), for the channels
   * of an imported bundle (REQ-CH-013). Off when absent, as under `local` and `memory`.
   */
  destinations?: DestinationPolicy;
  /** Fixed outbound addresses of this deployment (REQ-ARC-004). */
  egressAddresses?: readonly string[];
  /** Under `aws`: the deployment's own buckets, which `s3` channels may not name (Q-704). */
  deploymentBuckets?: readonly string[];
  /** Under `aws`: the connection test in the channel function (Q-725). */
  channelTester?: (channel: CompiledChannel) => Promise<ChannelTestResult>;
  /**
   * Set under the `aws` runtime only (`scheduleSyncFor`): each snapshot publish then syncs the
   * tenant's poll schedules (Q-289 point 2).
   */
  schedules?: ScheduleSync;
  logger?: BaseLogger;
  /**
   * The WP-309 run functions' adapters, for the monitoring actions (WP-504b). The actions stay on
   * the mock world when absent.
   */
  engine?: ActionDeps;
  /**
   * WP-720 (Q-750): makes the runner `applyConfigImport` starts imports through, from the
   * executor that runs one. Default: in this process after the response.
   */
  importRunner?: (execute: ImportExecutor) => ImportRunner;
}

/** The snapshots every config change publishes to, syncing poll schedules under `aws`. */
const snapshotsOf = (deps: RealSourcesDeps): ConfigSnapshots =>
  deps.schedules === undefined
    ? deps.snapshots
    : syncingSnapshots(deps.snapshots, deps.schedules, deps.logger);

/** What runs this deployment's poll schedules: EventBridge Scheduler where the API syncs them. */
const cronSchedulerOf = (deps: RealSourcesDeps): CronScheduler =>
  deps.schedules === undefined ? 'node-cron' : 'eventbridge';

/** Config bundle import and export, as the API and the `import` function both run them. */
function bundlesDepsOf(deps: RealSourcesDeps, snapshots: ConfigSnapshots): BundlesDeps {
  return {
    db: deps.db,
    bundles: createBundlesRepository(),
    blobs: deps.blobs,
    clock: deps.clock,
    snapshots,
    tracking: deps.tracking,
    sourceEnv: deps.sourceEnv ?? 'local',
    ...(deps.destinations === undefined ? {} : { destinations: deps.destinations }),
    // Q-587: bundle channels are checked with the registered settings schemas.
    registry: deps.channelRegistry,
    cronScheduler: cronSchedulerOf(deps),
    ...(deps.logger ? { logger: deps.logger } : {}),
    // WP-720: the asynchronous import audits as the admin who applied it.
    audit: dbAuditWriter(createAuditRepository(deps.db)),
  };
}

/**
 * WP-720 (Q-750): runs one import job over the same stores as the API's bundles source; the
 * `import` function's work, and the local runner's.
 */
export function importExecutorFor(deps: RealSourcesDeps): ImportExecutor {
  const bundles = bundlesDepsOf(deps, snapshotsOf(deps));
  return (job) => executeImport(bundles, job);
}

export function realSources(deps: RealSourcesDeps): (principal: Principal) => Partial<Sources> {
  const snapshots = snapshotsOf(deps);
  const repos = {
    db: deps.db,
    members: createMembersRepository(deps.db),
    apiKeys: createApiKeysRepository(),
    audit: createAuditRepository(deps.db),
  };
  const bundlesBase = bundlesDepsOf(deps, snapshots);
  const execute: ImportExecutor = (job) => executeImport(bundlesBase, job);
  const bundles: BundlesDeps = {
    ...bundlesBase,
    runner:
      deps.importRunner?.(execute) ??
      inlineImportRunner(execute, deps.logger ? { logger: deps.logger } : {}),
  };
  const publisher = configPublisher({ ...deps, snapshots });
  const codeListsRepo = createCodeListsRepository();
  const configArea = { db: deps.db, blobs: deps.blobs, clock: deps.clock, publisher };
  const grammarsRepo = createGrammarsRepository();
  const mappingsArea = {
    ...configArea,
    mappings: createMappingsRepository(),
    grammars: grammarsRepo,
    runtime: deps.runtime ?? createQuickJsRuntime(),
  };
  const grammars = {
    ...configArea,
    grammars: grammarsRepo,
    // Field rules of a sample are checked against the tenant's code lists (REQ-CL-002).
    codeLists: tenantCodeLists(codeListsRepo),
  };
  const partners = {
    db: deps.db,
    clock: deps.clock,
    publisher,
    partners: createPartnersRepository(),
  };
  const channelsRepo = createChannelsRepository();
  const routes = {
    ...partners,
    routes: createRoutesRepository(),
    channels: channelsRepo,
  };
  const rules = { ...partners, rules: createRulesRepository() };
  const archive = { ...partners, archive: createArchiveRepository() };
  // WP-504c: the dry run reads the snapshot and the sample, and writes to stores of its own.
  const dryRun = {
    snapshots: deps.snapshots,
    blobs: deps.blobs,
    runtime: mappingsArea.runtime,
    channelRegistry: deps.channelRegistry,
    clock: deps.clock,
  };
  const channels = {
    db: deps.db,
    clock: deps.clock,
    publisher,
    channels: channelsRepo,
    registry: deps.channelRegistry,
    cronScheduler: cronSchedulerOf(deps),
    secrets: deps.secrets,
    egressAddresses: deps.egressAddresses ?? [],
    ...(deps.destinations === undefined ? {} : { destinations: deps.destinations }),
    tracking: deps.tracking,
    ...(deps.logger ? { logger: deps.logger } : {}),
    ...(deps.deploymentBuckets === undefined ? {} : { deploymentBuckets: deps.deploymentBuckets }),
    ...(deps.channelTester === undefined ? {} : { tester: deps.channelTester }),
  };
  const alerts = {
    ...partners,
    secrets: deps.secrets,
    httpsOnly: deps.httpsWebhooksOnly ?? false,
    ...(deps.destinations === undefined ? {} : { destinations: deps.destinations }),
    ...(deps.logger ? { logger: deps.logger } : {}),
  };
  // WP-813: the delivery log, and test events through the engine's queue.
  const webhooks = {
    ...alerts,
    tracking: deps.tracking,
    ...(deps.engine === undefined ? {} : { queue: deps.engine.adapters.queue }),
  };
  const invitations = {
    db: deps.db,
    invitations: createInvitationsRepository(deps.db),
    tracking: deps.tracking,
    mailer: deps.mailer,
    clock: deps.clock,
    consoleUrl: deps.consoleUrl ?? null,
  };
  const identityProviders = {
    db: deps.db,
    repo: createIdentityProvidersRepository(deps.db),
    admin: deps.identityProviders ?? null,
    resolveTxt: deps.resolveTxt ?? systemTxtResolver(),
    clock: deps.clock,
    stubTestDomains: deps.stubTestDomains === true,
  };
  const monitoring = { tracking: deps.tracking, search: deps.search, blobs: deps.blobs };
  const engine = deps.engine && {
    ...deps.engine,
    runs: deps.engine.runs ?? createRunFunctions(deps.engine),
  };
  return (principal) => ({
    partners: databasePartnersSource(partners, principal.tenantId),
    channels: databaseChannelsSource(channels, principal.tenantId),
    routes: {
      ...databaseRoutesSource(routes, principal.tenantId),
      dryRun: routeDryRun(dryRun, principal.tenantId),
    },
    rules: databaseRulesSource(rules, principal.tenantId),
    admin: databaseAdminSource(repos, principal.tenantId, deps.clock),
    invitations: databaseInvitationsSource(invitations, principal.tenantId),
    identityProviders: databaseIdentityProvidersSource(identityProviders, principal.tenantId),
    counters: trackingCountersSource(deps.tracking, principal.tenantId),
    runs: trackingRunsSource(monitoring, principal.tenantId),
    ...(engine ? { actions: engineActionsSource(engine, principal) } : {}),
    stats: searchStatsSource(deps.search, principal.tenantId),
    bundles: databaseBundlesSource(bundles, principal.tenantId),
    grammars: databaseGrammarsSource(grammars, principal.tenantId),
    mappings: databaseMappingsSource(mappingsArea, principal),
    mappingTests: databaseMappingTestsSource(mappingsArea, principal.tenantId),
    codeLists: databaseCodeListsSource(
      { ...configArea, codeLists: codeListsRepo },
      principal.tenantId,
    ),
    alerts: databaseAlertRulesSource(alerts, principal.tenantId),
    webhooks: databaseWebhooksSource(webhooks, principal.tenantId),
    archive: databaseArchiveSource(archive, principal.tenantId),
  });
}
