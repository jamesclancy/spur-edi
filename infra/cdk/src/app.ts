import { type App, AspectPriority, Aspects, Tags } from 'aws-cdk-lib';
import type { EnvironmentConfig } from './config/index.ts';
import type { NextSiteCode } from './constructs/next-site.ts';
import { FunctionEnvironmentGuard, SpurFunction } from './constructs/spur-function.ts';
import type { FunctionCodeFactory } from './functions/bundle.ts';
import type { TaskImageFactory } from './functions/task-image.ts';
import { AnalyticsStack } from './stacks/analytics-stack.ts';
import { ApiStack } from './stacks/api-stack.ts';
import { AuthStack } from './stacks/auth-stack.ts';
import { DataStack } from './stacks/data-stack.ts';
import { EdgeStack } from './stacks/edge-stack.ts';
import { InboundStack } from './stacks/inbound-stack.ts';
import { KeysStack } from './stacks/keys-stack.ts';
import { McpStack } from './stacks/mcp-stack.ts';
import { MigrateStack } from './stacks/migrate-stack.ts';
import { NetworkStack } from './stacks/network-stack.ts';
import { ObservabilityStack } from './stacks/observability-stack.ts';
import { SearchStack } from './stacks/search-stack.ts';
import { StorageStack } from './stacks/storage-stack.ts';
import { TrackingStack } from './stacks/tracking-stack.ts';
import { WebStack } from './stacks/web-stack.ts';
import { WorkersStack } from './stacks/workers-stack.ts';

/**
 * Context every spur app is built with. Cross-stack references stay strong (an export cannot be
 * removed while a later stack imports it), set explicitly so synth does not warn.
 */
export const SPUR_APP_CONTEXT: Readonly<Record<string, unknown>> = {
  '@aws-cdk/core:defaultCrossStackReferences': 'strong',
};

export interface SpurStacks {
  readonly keys: KeysStack;
  readonly auth: AuthStack;
  readonly network: NetworkStack;
  readonly storage: StorageStack;
  readonly data: DataStack;
  readonly tracking: TrackingStack;
  readonly search: SearchStack;
  readonly analytics: AnalyticsStack;
  readonly migrate: MigrateStack;
  readonly workers: WorkersStack;
  readonly inbound: InboundStack;
  readonly api: ApiStack;
  readonly edge: EdgeStack;
  readonly web: WebStack;
  readonly observability: ObservabilityStack;
  /** WP-820: the hosted MCP server, only when `mcp.enabled` is true (Q-956). */
  readonly mcp?: McpStack;
}

export interface SpurAppOptions {
  /**
   * How function code is made: `bundledFunctionCode` (esbuild, what `bin/spur.ts` uses) or a stub
   * asset in tests, so synth stays fast.
   */
  readonly functionCode: FunctionCodeFactory;
  /** The console's OpenNext output (`openNextCode`, what `bin/spur.ts` uses) or a stub in tests. */
  readonly webCode: () => NextSiteCode;
  /**
   * The `large` task's image (WP-709b): `bundledTaskImage` (the bundle with apps/worker/Dockerfile,
   * what `bin/spur.ts` uses) or a stub in tests, so synth needs no bundle.
   */
  readonly taskImage: TaskImageFactory;
}

/**
 * Adds one environment's stacks to the app, named `spur-<env>-<stack>`. Every resource is
 * tagged `spur:env` and `spur:component` for cost allocation (NFR-10).
 */
export function buildSpurApp(
  app: App,
  config: EnvironmentConfig,
  options: SpurAppOptions,
): SpurStacks {
  const env = { account: config.account, region: config.region };
  const common = { env, config, terminationProtection: config.deletionProtection };
  const name = (stack: string) => `spur-${config.envName}-${stack}`;

  const keys = new KeysStack(app, name('keys'), {
    ...common,
    description: `spur ${config.envName}: customer-managed KMS key`,
  });
  const auth = new AuthStack(app, name('auth'), {
    ...common,
    key: keys.key,
    functionCode: options.functionCode,
    description: `spur ${config.envName}: Cognito user pool and the console's app client`,
  });
  const network = new NetworkStack(app, name('network'), {
    ...common,
    description: `spur ${config.envName}: VPC, NAT Elastic IPs, channel subnets`,
  });
  const storage = new StorageStack(app, name('storage'), {
    ...common,
    key: keys.key,
    description: `spur ${config.envName}: payload bucket`,
  });

  const data = new DataStack(app, name('data'), {
    ...common,
    key: keys.key,
    vpc: network.vpc,
    proxySecurityGroup: network.securityGroups.rdsProxy,
    migrateSecurityGroup: network.securityGroups.migrate,
    description: `spur ${config.envName}: Aurora PostgreSQL, RDS Proxy, database secrets`,
  });
  const tracking = new TrackingStack(app, name('tracking'), {
    ...common,
    key: keys.key,
    description: `spur ${config.envName}: DynamoDB tracking table`,
  });
  const search = new SearchStack(app, name('search'), {
    ...common,
    key: keys.key,
    description: `spur ${config.envName}: OpenSearch domain`,
  });

  // WP-609: the table stream to Firehose, Iceberg tables and the Athena workgroup.
  const analytics = new AnalyticsStack(app, name('analytics'), {
    ...common,
    key: keys.key,
    trackingTable: tracking.table,
    functionCode: options.functionCode,
    description: `spur ${config.envName}: analytics (Firehose to Iceberg, Athena workgroup)`,
  });

  // Section 16: deployed and run before the code stacks, which depend on it (REQ-DB-005).
  const migrate = new MigrateStack(app, name('migrate'), {
    ...common,
    key: keys.key,
    network,
    data,
    search,
    functionCode: options.functionCode,
    description: `spur ${config.envName}: migrate function`,
  });

  const workers = new WorkersStack(app, name('workers'), {
    ...common,
    key: keys.key,
    vpc: network.vpc,
    channelSecurityGroup: network.securityGroups.channel,
    payloadBucket: storage.payloadBucket,
    trackingTable: tracking.table,
    search,
    auth,
    functionCode: options.functionCode,
    taskImage: options.taskImage,
    description: `spur ${config.envName}: job queues, job functions, scheduler, indexer, large task`,
  });

  const api = new ApiStack(app, name('api'), {
    ...common,
    network,
    data,
    search,
    workers,
    auth,
    key: keys.key,
    functionCode: options.functionCode,
    description: `spur ${config.envName}: HTTP API, api and inbound-http functions`,
  });
  const web = new WebStack(app, name('web'), {
    ...common,
    key: keys.key,
    payloadBucket: storage.payloadBucket,
    auth,
    webCode: options.webCode,
    description: `spur ${config.envName}: console (OpenNext on CloudFront, S3 and Lambda)`,
  });
  const edge = new EdgeStack(app, name('edge'), {
    ...common,
    api,
    // The API web ACL's per-IP rule leaves the console server's marked calls out.
    consoleMarker: web.consoleMarker,
    description: `spur ${config.envName}: API CloudFront, WAF and the http-in mTLS domain`,
  });

  const inbound = new InboundStack(app, name('inbound'), {
    ...common,
    key: keys.key,
    vpc: network.vpc,
    payloadBucket: storage.payloadBucket,
    trackingTable: tracking.table,
    workers,
    functionCode: options.functionCode,
    description: `spur ${config.envName}: pushed-file edge (job-ingest, Transfer Family, SES)`,
  });

  // WP-820 (Q-956): off by default; on, its function joins the dashboard and its alarms below.
  // The schema refuses `mcp.enabled` without the MCP app client, the server's audience.
  const mcpClientId = auth.mcpClientId;
  const mcp =
    config.mcp.enabled && mcpClientId !== undefined
      ? new McpStack(app, name('mcp'), {
          ...common,
          issuer: auth.issuer,
          mcpClientId,
          functionCode: options.functionCode,
          description: `spur ${config.envName}: hosted MCP server, its route, WAF and domain`,
        })
      : undefined;

  workers.addDependency(migrate, 'migrate runs before new worker code goes live');
  api.addDependency(migrate, 'migrate runs before new api code goes live');
  inbound.addDependency(migrate, 'migrate runs before new job-ingest code goes live');

  // Every function built so far, by its fixed name: a function a later package adds to any
  // stack shows on the dashboard without listing it here.
  const functionNames = [
    ...app.node
      .findAll()
      .filter((c): c is SpurFunction => c instanceof SpurFunction)
      .map((f) => f.functionName),
    web.site.serverFunctionName,
  ];
  const observability = new ObservabilityStack(app, name('observability'), {
    ...common,
    key: keys.key,
    functionNames,
    searchDomainName: search.domainName,
    description: `spur ${config.envName}: alarms, alarm topic and dashboard`,
  });

  const stacks: SpurStacks = {
    keys,
    auth,
    network,
    storage,
    data,
    tracking,
    search,
    analytics,
    migrate,
    workers,
    api,
    inbound,
    edge,
    web,
    observability,
    ...(mcp === undefined ? {} : { mcp }),
  };
  for (const [component, stack] of Object.entries(stacks)) {
    Tags.of(stack).add('spur:env', config.envName);
    Tags.of(stack).add('spur:component', component);
  }
  // P6 note 3: no function in any stack of the app, present or added later, may turn off TLS
  // checks or carry credentials. Read-only priority: it runs after every mutating aspect.
  Aspects.of(app).add(new FunctionEnvironmentGuard(), { priority: AspectPriority.READONLY });
  return stacks;
}
