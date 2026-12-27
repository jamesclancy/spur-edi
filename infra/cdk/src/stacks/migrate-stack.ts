import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CfnOutput } from 'aws-cdk-lib';
import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';
import { SpurFunction } from '../constructs/spur-function.ts';
import {
  DATABASE_CA_FILE,
  DATABASE_CA_PATH,
  type FunctionCodeFactory,
  type FunctionEntry,
  REPO_ROOT,
} from '../functions/bundle.ts';
import { SpurStack, type SpurStackProps } from './common.ts';
import type { DataStack } from './data-stack.ts';
import { type NetworkStack, SUBNET_GROUPS } from './network-stack.ts';
import type { SearchStack } from './search-stack.ts';

const MIGRATIONS = 'packages/db/migrations';

/**
 * The migration files `@spur/db` reads beside the bundle (`/var/task/migrations/`, which its
 * `defaultMigrationsDir` finds from `dist/index.js`): the journal and each SQL file it lists.
 */
function migrationFiles(): { from: string; to: string }[] {
  const journal = JSON.parse(
    readFileSync(join(REPO_ROOT, MIGRATIONS, 'meta/_journal.json'), 'utf8'),
  ) as { entries: { tag: string }[] };
  return [
    { from: `${MIGRATIONS}/meta/_journal.json`, to: 'migrations/meta/_journal.json' },
    ...journal.entries.map(({ tag }) => ({
      from: `${MIGRATIONS}/${tag}.sql`,
      to: `migrations/${tag}.sql`,
    })),
  ];
}

/** The `migrate` entry, its migrations and the database CA bundle (P6 note 2). */
export const MIGRATE_FUNCTION_ENTRY: FunctionEntry = {
  path: 'apps/worker/src/lambda/migrate.ts',
  scriptSandbox: false,
  // WP-608k: WP-721's recompile-mappings compiles every stored version (bundle-recompile.ts).
  compiles: true,
  files: [...migrationFiles(), DATABASE_CA_FILE],
};

export interface MigrateStackProps extends SpurStackProps {
  readonly key: IKey;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly search: SearchStack;
  readonly functionCode: FunctionCodeFactory;
}

// Q-781: the second `cdk deploy` switches the new code in, after migrate succeeds.
/**
 * The `migrate` function (WP-606, section 16) in its own stack, which needs no code stack: the
 * deploy workflow deploys it with the data stacks, runs it, and only then deploys the workers,
 * api and inbound stacks, which depend on it (REQ-DB-005, Q-781). It runs in the application subnets with the
 * migrate group, which reaches the cluster writer directly (the advisory lock needs one stable
 * session), one at a time.
 */
export class MigrateStack extends SpurStack {
  readonly migrate: SpurFunction;

  constructor(scope: Construct, id: string, props: MigrateStackProps) {
    super(scope, id, props);
    const { config, network, data, search } = props;

    this.migrate = new SpurFunction(this, 'Migrate', {
      config,
      name: 'migrate',
      description: 'Forward-only migrations, spur_app password, search template (section 16)',
      entry: MIGRATE_FUNCTION_ENTRY,
      code: props.functionCode,
      size: config.functions.migrate,
      vpc: {
        vpc: network.vpc,
        subnetGroupName: SUBNET_GROUPS.application,
        securityGroups: [network.securityGroups.migrate],
      },
      reservedConcurrency: 1,
      environment: {
        SPUR_RUNTIME: 'aws',
        SPUR_AWS_REGION: config.region,
        SPUR_OPENSEARCH_URL: `https://${search.domain.domainEndpoint}`,
        // Q-692: the secrets, never a URL with a password.
        SPUR_DATABASE_OWNER_SECRET_ARN: data.ownerSecret.secretArn,
        SPUR_DATABASE_APP_SECRET_ARN: data.appSecret.secretArn,
        SPUR_DATABASE_HOST: data.cluster.clusterEndpoint.hostname,
        SPUR_DATABASE_CA_FILE: DATABASE_CA_PATH,
      },
    });

    // REQ-SEC-011: the owner secret it migrates with and the app secret it sets spur_app's
    // password from; nothing under channels/.
    const secrets = [data.ownerSecret.secretArn, data.appSecret.secretArn];
    const role = this.migrate.role;
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['secretsmanager:GetSecretValue'],
        resources: secrets,
      }),
    );
    // The key only through Secrets Manager, and only for those two secrets.
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['kms:Decrypt'],
        resources: [props.key.keyArn],
        conditions: {
          StringEquals: {
            'kms:ViaService': `secretsmanager.${config.region}.amazonaws.com`,
            'kms:EncryptionContext:SecretARN': secrets,
          },
        },
      }),
    );
    search.grantBootstrap(role);

    new CfnOutput(this, 'MigrateFunctionName', {
      value: this.migrate.function.functionName,
      description: 'The function the deploy workflow invokes before new code goes live',
      exportName: `spur-${config.envName}-migrate-function-name`,
    });
  }
}
