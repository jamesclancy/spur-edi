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
  /** The `aws` adapter environment, plus the function's own variables (the API's, WP-602b). */
  readonly environment: SpurFunctionEnvironment & { readonly [name: string]: string };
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

/** The CloudFormation type the guard inspects, whichever construct made the resource. */
const LAMBDA_FUNCTION_TYPE = 'AWS::Lambda::Function';

/**
 * Fails synth when any Lambda function in the app has a forbidden environment variable (P6
 * note 3, REQ-SEC-003). It matches resources by CloudFormation type, so an L1 or raw
 * `CfnResource` is covered, and reads the rendered properties, so escape-hatch overrides
 * (`addPropertyOverride`) are seen. `buildSpurApp` adds it to the app with
 * `AspectPriority.READONLY`, so it runs after every mutating aspect.
 */
export class FunctionEnvironmentGuard implements IAspect {
  visit(node: IConstruct): void {
    if (!CfnResource.isCfnResource(node) || node.cfnResourceType !== LAMBDA_FUNCTION_TYPE) return;
    const stack = Stack.of(node);
    const rendered = stack.resolve(node._toCloudFormation()) as {
      Resources?: Record<string, { Properties?: { Environment?: { Variables?: object } } }>;
    };
    for (const resource of Object.values(rendered.Resources ?? {})) {
      for (const name of Object.keys(resource.Properties?.Environment?.Variables ?? {})) {
        const reason = forbiddenEnvironmentVariable(name);
        if (reason !== undefined) {
          throw new Error(`${node.node.path}: environment variable ${name} ${reason}`);
        }
      }
    }
  }
}
