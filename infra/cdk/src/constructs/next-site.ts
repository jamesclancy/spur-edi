import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Duration, type RemovalPolicy } from 'aws-cdk-lib';
import type { ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  HeadersFrameOption,
  HeadersReferrerPolicy,
  HttpVersion,
  OriginRequestPolicy,
  ResponseHeadersPolicy,
  SecurityPolicyProtocol,
  ViewerProtocolPolicy,
} from 'aws-cdk-lib/aws-cloudfront';
import { FunctionUrlOrigin, S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import { Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import {
  Architecture,
  Code,
  FunctionUrlAuthType,
  Function as LambdaFunction,
  Runtime,
} from 'aws-cdk-lib/aws-lambda';
import { LogGroup, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption } from 'aws-cdk-lib/aws-s3';
import {
  BucketDeployment,
  CacheControl,
  type ISource,
  Source,
} from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';
import { OTEL_WRAPPER, SECRETS_EXTENSION, tracingOptions } from './spur-function.ts';

/** Where the static assets sit in the bucket; CloudFront's S3 origin path. */
export const ASSETS_PREFIX = '_assets';

/**
 * WP-1006 (SPEC-Q-1259): the landing page's narrated clips, served as static files from the
 * assets bucket rather than through the server (apps/web/public/welcome/assets/clips, copied by
 * the console's codegen under content-hashed names).
 */
export const CLIPS_PATH = 'welcome/assets/clips/*';

/**
 * The console's security headers for the clips (apps/web/src/server/security-headers.ts, with
 * the landing page's no-script policy), since the proxy does not see requests CloudFront answers
 * from the bucket.
 */
export const CLIPS_CSP =
  "default-src 'self'; script-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

/** The OpenNext build's output (`apps/web/.open-next`), as CDK code and asset sources. */
export interface NextSiteCode {
  /** `server-functions/default`: the server function's bundle (handler `index.handler`). */
  readonly server: Code;
  /** `assets`: the files CloudFront serves from the bucket (`_next/static/…`, `BUILD_ID`). */
  readonly assets: ISource;
}

/**
 * The real OpenNext output in `dir` (`apps/web/.open-next`), as `bin/spur.ts` deploys it. Fails
 * with the command to run when the console has not been built.
 */
export function openNextCode(dir: string): NextSiteCode {
  const server = join(dir, 'server-functions', 'default');
  const assets = join(dir, 'assets');
  if (!existsSync(join(server, 'index.mjs')) || !existsSync(assets)) {
    throw new Error(`no OpenNext output in ${dir}: run pnpm --filter @spur/web build:aws first`);
  }
  return { server: Code.fromAsset(server), assets: Source.asset(assets) };
}

export interface NextSiteProps {
  /** `spur-<env>-web`: the server function and its role are named after it. */
  readonly name: string;
  readonly code: NextSiteCode;
  readonly memoryMiB: number;
  readonly timeoutSeconds: number;
  readonly logRetentionDays: number;
  /** The ADOT layer of the server's traces (WP-605). */
  readonly adotLayerArn: string;
  readonly removalPolicy: RemovalPolicy;
  /** The server's environment: names, URLs and ARNs only, never a secret value (Q-692). */
  readonly environment: Readonly<Record<string, string>>;
  readonly domainName: string;
  /** A certificate in us-east-1 for `domainName` (CloudFront). */
  readonly certificate: ICertificate;
  /** Headers CloudFront adds to every request for the server (the Q-775 origin guard). */
  readonly originHeaders: Readonly<Record<string, string>>;
  /** The console's web ACL (scope CLOUDFRONT). */
  readonly webAclId: string;
}

/**
 * The console on AWS (WP-603 deliverable 2, Q-695, ADR-009): OpenNext's static assets in a
 * private bucket that only the distribution reads (origin access control), and its server
 * function (Node.js 24, arm64) behind a function URL for every other path. Caching is off for the
 * server, since every console page is dynamic (session, nonce CSP), and on for hashed assets.
 * Response headers are left to the app (WP-534 sets them in proxy.ts).
 */
export class NextSite extends Construct {
  readonly bucket: Bucket;
  readonly server: LambdaFunction;
  /** The server function's fixed name, as a plain string (for the dashboard, WP-605). */
  readonly serverFunctionName: string;
  readonly role: Role;
  readonly distribution: Distribution;

  constructor(scope: Construct, id: string, props: NextSiteProps) {
    super(scope, id);
    this.bucket = new Bucket(this, 'Assets', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      removalPolicy: props.removalPolicy,
    });

    this.role = new Role(this, 'ServerRole', {
      roleName: `${props.name}-server`,
      description: `${props.name}-server: execution role`,
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
    });
    const logGroup = new LogGroup(this, 'ServerLogs', {
      logGroupName: `/aws/lambda/${props.name}-server`,
      retention: props.logRetentionDays as RetentionDays,
      removalPolicy: props.removalPolicy,
    });
    logGroup.grantWrite(this.role);
    this.serverFunctionName = `${props.name}-server`;
    this.server = new LambdaFunction(this, 'Server', {
      functionName: this.serverFunctionName,
      description: 'spur console: OpenNext server function',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      handler: 'index.handler',
      code: props.code.server,
      memorySize: props.memoryMiB,
      timeout: Duration.seconds(props.timeoutSeconds),
      role: this.role,
      logGroup,
      // Q-692 point 3: the session and OIDC secrets are read through the extension.
      paramsAndSecrets: SECRETS_EXTENSION,
      environment: { ...props.environment, AWS_LAMBDA_EXEC_WRAPPER: OTEL_WRAPPER },
      ...tracingOptions(this, props.adotLayerArn),
    });
    // Q-775: a public function URL. CloudFront origin access control signs requests to a function
    // URL, but then every POST must carry its body's SHA-256, which browsers do not send. So
    // CloudFront sends `originHeaders` instead, which the console's proxy requires.
    const url = this.server.addFunctionUrl({ authType: FunctionUrlAuthType.NONE });

    const assetsOrigin = S3BucketOrigin.withOriginAccessControl(this.bucket, {
      originPath: `/${ASSETS_PREFIX}`,
    });
    // SPEC-Q-1259: the clips' headers, set at the edge.
    const clipsHeaders = new ResponseHeadersPolicy(this, 'ClipsHeaders', {
      responseHeadersPolicyName: `${props.name}-clips`,
      comment: `${props.name}: the landing clips' security headers`,
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: CLIPS_CSP, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: HeadersFrameOption.DENY, override: true },
        referrerPolicy: {
          referrerPolicy: HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
        strictTransportSecurity: {
          accessControlMaxAge: Duration.seconds(31_536_000),
          includeSubdomains: true,
          override: true,
        },
      },
    });
    this.distribution = new Distribution(this, 'Distribution', {
      comment: `${props.name}: console`,
      domainNames: [props.domainName],
      certificate: props.certificate,
      webAclId: props.webAclId,
      // REQ-SEC-004: TLS 1.2 or later for viewers.
      minimumProtocolVersion: SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: new FunctionUrlOrigin(url, {
          readTimeout: Duration.seconds(props.timeoutSeconds),
          customHeaders: { ...props.originHeaders },
        }),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_ALL,
        cachePolicy: CachePolicy.CACHING_DISABLED,
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        compress: true,
      },
      additionalBehaviors: {
        // Content-hashed build output: cached at the edge.
        '_next/static/*': {
          origin: assetsOrigin,
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: CachePolicy.CACHING_OPTIMIZED,
          compress: true,
        },
        // WP-1006 (SPEC-Q-1259): the content-hashed landing clips, with range requests from S3.
        [CLIPS_PATH]: {
          origin: assetsOrigin,
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy: clipsHeaders,
          // WebM is already compressed.
          compress: false,
        },
      },
    });

    // The upload's own role, with a fixed name like every other role (REQ-SEC-011).
    const deployRole = new Role(this, 'AssetsDeployRole', {
      roleName: `${props.name}-assets-deploy`,
      description: `${props.name}: uploads the console's static assets`,
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
    });
    const deployLogs = new LogGroup(this, 'AssetsDeployLogs', {
      logGroupName: `/aws/lambda/${props.name}-assets-deploy`,
      retention: props.logRetentionDays as RetentionDays,
      removalPolicy: props.removalPolicy,
    });
    deployLogs.grantWrite(deployRole);
    new BucketDeployment(this, 'AssetsDeployment', {
      sources: [props.code.assets],
      destinationBucket: this.bucket,
      destinationKeyPrefix: ASSETS_PREFIX,
      // Earlier builds' hashed files stay, so pages open during a deploy keep loading.
      prune: false,
      cacheControl: [CacheControl.fromString('public,max-age=31536000,immutable')],
      role: deployRole,
      logGroup: deployLogs,
      memoryLimit: 512,
    });
  }
}
