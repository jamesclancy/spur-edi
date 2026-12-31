import type { awsAdapterEnvSchema } from '@spur/adapters-aws';
import { CfnResource, Duration, type IAspect, Stack } from 'aws-cdk-lib';
import type { ISecurityGroup, IVpc } from 'aws-cdk-lib/aws-ec2';
import { Effect, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import {
  Architecture,
  type ILayerVersion,
  Function as LambdaFunction,
  LayerVersion,
  ParamsAndSecretsLayerVersion,
  ParamsAndSecretsLogLevel,
  ParamsAndSecretsVersions,
  Runtime,
  Tracing,
} from 'aws-cdk-lib/aws-lambda';
import { LogGroup, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct, type IConstruct } from 'constructs';
import type { z } from 'zod';
import type { EnvironmentConfig } from '../config/index.ts';
import {
  BUNDLE_HANDLER,
  type FunctionCodeFactory,
  type FunctionEntry,
} from '../functions/bundle.ts';
import { removalPolicyOf } from '../stacks/common.ts';

type AwsAdapterEnvInput = z.input<typeof awsAdapterEnvSchema>;

/**
 * A function's environment: every variable of `awsAdapterEnvSchema` (WP-604b) by name, as a
 * string, plus `SPUR_RUNTIME=aws`. A missing required variable or a misspelt name is a compile
 * error. Values are names, URLs and ARNs, never a secret (REQ-SEC-003).
 */
export type SpurFunctionEnvironment = { readonly SPUR_RUNTIME: 'aws' } & {
  readonly [K in keyof AwsAdapterEnvInput]: string;
};

/**
 * The `migrate` function's environment (WP-606, Q-780): no queue, table or bucket, so its stack
 * needs no code stack and deploys before them.
 */
export interface MigrateFunctionEnvironment {
  readonly SPUR_RUNTIME: 'aws';
  readonly SPUR_AWS_REGION: string;
  readonly SPUR_OPENSEARCH_URL: string;
  readonly SPUR_DATABASE_OWNER_SECRET_ARN: string;
  readonly SPUR_DATABASE_APP_SECRET_ARN: string;
  readonly SPUR_DATABASE_HOST: string;
  readonly SPUR_DATABASE_CA_FILE: string;
}

/**
 * The `analytics` function's environment (WP-609): it writes only to its Firehose stream, so it
 * gets no queue, table, bucket or database variable.
 */
export interface AnalyticsFunctionEnvironment {
  readonly SPUR_RUNTIME: 'aws';
  readonly SPUR_AWS_REGION: string;
  readonly SPUR_FIREHOSE_STREAM: string;
}

/**
 * The `pre-token-generation` function's environment (WP-711): it reads users of its user pool
 * only, so it gets the region and nothing else.
 */
export interface PreTokenFunctionEnvironment {
  readonly SPUR_RUNTIME: 'aws';
  readonly SPUR_AWS_REGION: string;
}

/**
 * The hosted MCP server's environment (WP-820): the API it calls with each caller's token, its
 * resource URL and the identity provider that issues the tokens it accepts. No AWS resource.
 */
export interface McpFunctionEnvironment {
  readonly SPUR_RUNTIME: 'aws';
  readonly SPUR_API_URL: string;
  readonly SPUR_MCP_RESOURCE_URL: string;
  readonly SPUR_OIDC_ISSUER: string;
  readonly SPUR_MCP_OIDC_AUDIENCE: string;
  readonly SPUR_MCP_OIDC_SCOPES: string;
}

/**
 * The `provider-reconcile` function's environment (WP-810b): the API's database access, the pool
 * and its console client, and the auth stack's name, whose status changes it accepts. No queue,
 * table or bucket.
 */
export interface ProviderReconcileFunctionEnvironment {
  readonly SPUR_RUNTIME: 'aws';
  readonly SPUR_AWS_REGION: string;
  readonly SPUR_COGNITO_USER_POOL_ID: string;
  readonly SPUR_COGNITO_CONSOLE_CLIENT_ID: string;
  readonly SPUR_AUTH_STACK_NAME: string;
  readonly SPUR_DATABASE_SECRET_ARN: string;
  readonly SPUR_DATABASE_HOST: string;
  readonly SPUR_DATABASE_CA_FILE: string;
}

/** Size of one function, from the environment config. */
export interface FunctionSize {
  readonly memoryMiB: number;
  readonly timeoutSeconds: number;
}

export interface SpurFunctionProps {
  readonly config: EnvironmentConfig;
  /** The short name: the function is `spur-<env>-<name>` and so is its role. */
  readonly name: string;
  readonly description: string;
  readonly entry: FunctionEntry;
  readonly code: FunctionCodeFactory;
  readonly size: FunctionSize;
  /**
   * The `aws` adapter environment, plus the function's own variables (the API's, WP-602b), or
   * the `migrate`, `analytics`, `pre-token-generation`, `mcp` or `provider-reconcile` environment.
   */
  readonly environment: (
    | SpurFunctionEnvironment
    | MigrateFunctionEnvironment
    | AnalyticsFunctionEnvironment
    | PreTokenFunctionEnvironment
    | McpFunctionEnvironment
    | ProviderReconcileFunctionEnvironment
  ) & {
    readonly [name: string]: string;
  };
  /**
   * In the VPC: `poll-channel`, `job-deliver` and the connection test in the channel subnets,
   * the API and `inbound-http` in the application subnets (section 4).
   */
  readonly vpc?: {
    readonly vpc: IVpc;
    readonly subnetGroupName: string;
    readonly securityGroups: readonly ISecurityGroup[];
  };
  readonly reservedConcurrency?: number;
  /**
   * Adds the AWS Parameters and Secrets Lambda Extension, so the function reads a secret over
   * its local HTTP endpoint without the AWS SDK (Q-692 point 3, WP-603).
   */
  readonly secretsExtension?: boolean;
}

/**
 * The Parameters and Secrets Lambda Extension (Q-692 point 3): a pinned release, cache on, warnings
 * only in the log. CDK maps it to the AWS-published layer of the stack's region and architecture.
 */
export const SECRETS_EXTENSION = ParamsAndSecretsLayerVersion.fromVersion(
  ParamsAndSecretsVersions.V1_0_103,
  { cacheEnabled: true, logLevel: ParamsAndSecretsLogLevel.WARN },
);

/** The ADOT layer's handler wrapper: it starts OpenTelemetry before the function's handler. */
export const OTEL_WRAPPER = '/opt/otel-handler';

/**
 * Section 16 traces (WP-605): active X-Ray tracing and the ADOT layer from the config, whose
 * wrapper sends the function's spans to X-Ray, so one inbound file is one trace across stages
 * (the `traceparent` travels in job messages). `Tracing.ACTIVE` grants the role
 * `xray:PutTraceSegments` and `xray:PutTelemetryRecords`, which have no resource-level
 * permissions.
 */
export function tracingOptions(
  scope: Construct,
  adotLayerArn: string,
): { tracing: Tracing; layers: ILayerVersion[] } {
  return {
    tracing: Tracing.ACTIVE,
    layers: [LayerVersion.fromLayerVersionArn(scope, 'AdotLayer', adotLayerArn)],
  };
}

/**
 * Lambda's network interface management for a function in a VPC. The Describe actions have no
 * resource-level permissions, and Lambda checks the execution role for the others on any
 * resource when it attaches the function to its subnets (the AWS managed policy
 * AWSLambdaVPCAccessExecutionRole grants all of them on `*`).
 */
export const VPC_ACCESS_ACTIONS = [
  'ec2:CreateNetworkInterface',
  'ec2:DescribeNetworkInterfaces',
  'ec2:DescribeSubnets',
  'ec2:DeleteNetworkInterface',
  'ec2:AssignPrivateIpAddresses',
  'ec2:UnassignPrivateIpAddresses',
] as const;

/**
 * One spur Lambda function (WP-602 deliverable 2): Node.js 24 on arm64, the entry's ESM bundle,
 * memory and timeout from the config, its own log group with the configured retention, active
 * tracing with the ADOT layer (WP-605), and its own role with a fixed name and no managed policy, so every permission is a visible statement.
 */
export class SpurFunction extends Construct {
  readonly function: LambdaFunction;
  readonly role: Role;
  readonly logGroup: LogGroup;
  readonly functionName: string;

  constructor(scope: Construct, id: string, props: SpurFunctionProps) {
    super(scope, id);
    const { config } = props;
    this.functionName = `spur-${config.envName}-${props.name}`;
    this.role = new Role(this, 'Role', {
      roleName: this.functionName,
      description: `${this.functionName}: execution role`,
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
    });
    this.logGroup = new LogGroup(this, 'Logs', {
      logGroupName: `/aws/lambda/${this.functionName}`,
      retention: config.logRetentionDays as RetentionDays,
      removalPolicy: removalPolicyOf(config),
    });
    this.logGroup.grantWrite(this.role);
    if (props.vpc !== undefined) {
      this.role.addToPrincipalPolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [...VPC_ACCESS_ACTIONS],
          resources: ['*'],
        }),
      );
    }
    this.function = new LambdaFunction(this, 'Function', {
      functionName: this.functionName,
      description: props.description,
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      handler: BUNDLE_HANDLER,
      code: props.code(props.entry),
      memorySize: props.size.memoryMiB,
      timeout: Duration.seconds(props.size.timeoutSeconds),
      role: this.role,
      logGroup: this.logGroup,
      environment: { ...props.environment, AWS_LAMBDA_EXEC_WRAPPER: OTEL_WRAPPER },
      ...tracingOptions(this, config.observability.adotLayerArn),
      ...(props.secretsExtension === true ? { paramsAndSecrets: SECRETS_EXTENSION } : {}),
      ...(props.reservedConcurrency === undefined
        ? {}
        : { reservedConcurrentExecutions: props.reservedConcurrency }),
      ...(props.vpc === undefined
        ? {}
        : {
            vpc: props.vpc.vpc,
            vpcSubnets: { subnetGroupName: props.vpc.subnetGroupName },
            securityGroups: [...props.vpc.securityGroups],
          }),
    });
  }
}

/** Variables no function may carry (REQ-SEC-003, Q-692, section 4, P6 note 3). */
export function forbiddenEnvironmentVariable(name: string): string | undefined {
  // P6 note 3: turns off certificate checks for every outbound connection.
  if (name === 'NODE_TLS_REJECT_UNAUTHORIZED') return 'turns off TLS certificate checks';
  // Q-692: the database URL holds the password; functions read the secret instead.
  if (name === 'SPUR_DATABASE_URL') return 'carries database credentials';
  if (/PASSWORD/i.test(name)) return 'carries a password';
  if (name === 'AWS_ACCESS_KEY_ID' || name === 'AWS_SECRET_ACCESS_KEY') {
    return 'carries AWS credentials; functions use their role';
  }
  // Section 4: an endpoint override would send SDK calls elsewhere.
  if (name === 'AWS_ENDPOINT_URL' || name.startsWith('AWS_ENDPOINT_URL_')) {
    return 'overrides the AWS endpoints';
  }
  return undefined;
}

/** What an unresolved part of a value (a reference, a dynamic reference) stands for in its text. */
const TOKEN_TEXT = 'TOKEN';

/**
 * A CloudFormation dynamic reference (`{{resolve:secretsmanager:…}}`, `{{resolve:ssm-secure:…}}`,
 * `{{resolve:ssm:…}}`), resolved at deploy time; `SecretValue.secretsManager` renders as one.
 */
const DYNAMIC_REFERENCE = /\{\{\s*resolve:[\s\S]*?\}\}/gi;

/** `text` with each dynamic reference replaced by `TOKEN`. */
export const withoutDynamicReferences = (text: string): string =>
  text.replace(DYNAMIC_REFERENCE, TOKEN_TEXT);

/** The only `sslmode` that verifies the server's name and certificate (REQ-SEC-004). */
const STRONG_SSLMODE = 'verify-full';

/**
 * Values no function may carry (P6 note 3, Q-692, REQ-SEC-004): a database URL, connection
 * string or `PGSSLMODE` weaker than `sslmode=verify-full`, and credentials inside any URL.
 * `value` is a literal or the JSON of an unresolved token.
 */
export function forbiddenEnvironmentValue(name: string, value: string): string | undefined {
  if (name.toUpperCase() === 'PGSSLMODE' && value !== STRONG_SSLMODE) {
    return `sets sslmode ${value}, weaker than ${STRONG_SSLMODE}`;
  }
  // Anywhere in the value: after other text or whitespace, and with a token as user or password.
  // A dynamic reference may hold `/` and `:` (a secret name, an SSM path), so it reads as `TOKEN`.
  // A user part alone (`https://TOKEN@host`) is a credential too; `?` and `#` end the authority.
  if (/[a-z][a-z0-9+.-]*:\/\/[^/?#@\s"]+@/i.test(withoutDynamicReferences(value))) {
    return 'carries credentials in a URL';
  }
  // node-postgres decodes parameter names, so `ssl%6Dode` is `sslmode` too.
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Not percent-encoded text; check it as it is.
  }
  const sslmodes = [...decoded.matchAll(/sslmode=([^&\s"]*)/gi)].map((m) => m[1] ?? '');
  const weak = sslmodes.find((mode) => mode !== STRONG_SSLMODE);
  if (weak !== undefined) return `sets sslmode ${weak}, weaker than ${STRONG_SSLMODE}`;
  if (/postgres(ql)?:\/\//i.test(value) && sslmodes.length === 0) {
    return `is a database URL without sslmode=${STRONG_SSLMODE}`;
  }
  return undefined;
}

/**
 * A rendered environment value as the text it becomes at deploy time: `Fn::Join` parts are
 * joined, `Fn::Sub` keeps its template, and any other intrinsic (`Ref`, `Fn::GetAtt`, a
 * `{{resolve:…}}` reference inside one) stands in as `TOKEN`, as does a `{{resolve:…}}` dynamic
 * reference in any string part. So `postgres://u:${secret}@h`
 * reads `postgres://u:TOKEN@h`, and the value checks see the URL whole.
 */
export function renderedText(value: unknown): string {
  if (typeof value === 'string') return withoutDynamicReferences(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && value !== null) {
    const join = (value as Record<string, unknown>)['Fn::Join'];
    if (Array.isArray(join) && typeof join[0] === 'string' && Array.isArray(join[1])) {
      return join[1].map(renderedText).join(join[0]);
    }
    const sub = (value as Record<string, unknown>)['Fn::Sub'];
    if (typeof sub === 'string') return withoutDynamicReferences(sub);
    if (Array.isArray(sub) && typeof sub[0] === 'string') return withoutDynamicReferences(sub[0]);
  }
  return TOKEN_TEXT;
}

/** The CloudFormation type the guard inspects, whichever construct made the resource. */
const LAMBDA_FUNCTION_TYPE = 'AWS::Lambda::Function';

/**
 * Fails synth when any Lambda function in the app has a forbidden environment variable or value
 * (P6 note 3, REQ-SEC-003, REQ-SEC-004). It matches resources by CloudFormation type, so an L1 or raw
 * `CfnResource` is covered, and reads the rendered properties, so escape-hatch overrides
 * (`addPropertyOverride`) are seen. `buildSpurApp` adds it to the app with
 * `AspectPriority.READONLY`, so it runs after every mutating aspect.
 */
export class FunctionEnvironmentGuard implements IAspect {
  visit(node: IConstruct): void {
    if (!CfnResource.isCfnResource(node) || node.cfnResourceType !== LAMBDA_FUNCTION_TYPE) return;
    const stack = Stack.of(node);
    const rendered = stack.resolve(node._toCloudFormation()) as {
      Resources?: Record<
        string,
        { Properties?: { Environment?: { Variables?: Record<string, unknown> } } }
      >;
    };
    for (const resource of Object.values(rendered.Resources ?? {})) {
      const variables = resource.Properties?.Environment?.Variables ?? {};
      for (const [name, value] of Object.entries(variables)) {
        const text = renderedText(value);
        // The joined text, and for an intrinsic also its JSON (an `Fn::If` branch, for one).
        const reason =
          forbiddenEnvironmentVariable(name) ??
          forbiddenEnvironmentValue(name, text) ??
          (typeof value === 'string'
            ? undefined
            : forbiddenEnvironmentValue(name, JSON.stringify(value)));
        if (reason !== undefined) {
          throw new Error(`${node.node.path}: environment variable ${name} ${reason}`);
        }
      }
    }
  }
}
