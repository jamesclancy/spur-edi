import { INDEX_TEMPLATE_NAME, ISM_POLICY_ID } from '@spur/search';
import { Aws, CfnOutput, Lazy, Stack, Token } from 'aws-cdk-lib';
import { EbsDeviceVolumeType } from 'aws-cdk-lib/aws-ec2';
import {
  ArnPrincipal,
  type CfnRole,
  Effect,
  type IRole,
  PolicyDocument,
  PolicyStatement,
} from 'aws-cdk-lib/aws-iam';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import {
  type CfnDomain,
  Domain,
  EngineVersion,
  TLSSecurityPolicy,
} from 'aws-cdk-lib/aws-opensearchservice';
import type { Construct } from 'constructs';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';

/** HTTP actions the indexer, the API and migrate need (index template, documents, queries). */
export const SEARCH_HTTP_ACTIONS = [
  'es:ESHttpGet',
  'es:ESHttpHead',
  'es:ESHttpPost',
  'es:ESHttpPut',
  'es:ESHttpDelete',
] as const;

/**
 * The read-only actions of `grantSearch`: a `_search` query is a GET or POST (HEAD for probes).
 * No PUT or DELETE, and the paths exclude `_bulk` and index or template writes.
 */
export const SEARCH_READ_ACTIONS = ['es:ESHttpGet', 'es:ESHttpHead', 'es:ESHttpPost'] as const;

/** What `bootstrapSearchIndex` calls: GET and PUT on the template and the ISM policy only. */
export const SEARCH_BOOTSTRAP_ACTIONS = ['es:ESHttpGet', 'es:ESHttpPut'] as const;
export const SEARCH_BOOTSTRAP_PATHS = [
  `_index_template/${INDEX_TEMPLATE_NAME}`,
  `_plugins/_ism/policies/${ISM_POLICY_ID}`,
] as const;

export interface SearchStackProps extends SpurStackProps {
  readonly key: IKey;
}

/**
 * The search index (section 7, ADR-005): an OpenSearch Service domain across the configured AZs,
 * encrypted, HTTPS only, with IAM access. Fine-grained access control is off; the resource policy
 * names only the roles granted through `grantReadWrite` or `grantSearch`. The endpoint is public because the
 * indexer and ingest functions run outside the VPC and sign their requests (section 4).
 */
export class SearchStack extends SpurStack {
  readonly domain: Domain;
  readonly domainName: string;
  private readonly accessStatements: PolicyStatement[] = [];

  constructor(scope: Construct, id: string, props: SearchStackProps) {
    super(scope, id, props);
    const { config } = props;
    const { search } = config;
    this.domainName = `spur-${config.envName}-search`;

    this.domain = new Domain(this, 'Domain', {
      domainName: this.domainName,
      version: EngineVersion.openSearch(search.engineVersion),
      capacity: {
        dataNodes: search.dataNodes,
        dataNodeInstanceType: search.dataNodeInstanceType,
        ...(search.masterNodes === undefined
          ? {}
          : {
              masterNodes: search.masterNodes,
              masterNodeInstanceType: search.masterNodeInstanceType,
            }),
        multiAzWithStandbyEnabled: false,
      },
      zoneAwareness: { enabled: true, availabilityZoneCount: config.availabilityZones.length },
      ebs: { volumeSize: search.volumeSizeGiB, volumeType: EbsDeviceVolumeType.GP3 },
      encryptionAtRest: { enabled: true, kmsKey: props.key },
      nodeToNodeEncryption: true,
      enforceHttps: true,
      tlsSecurityPolicy: TLSSecurityPolicy.TLS_1_2_PFS,
      removalPolicy: removalPolicyOf(config),
    });

    // Set on the L1 resource, not through Domain.addAccessPolicies, which adds a custom-resource
    // Lambda function to call the API at deploy time.
    const cfnDomain = this.domain.node.defaultChild as CfnDomain;
    cfnDomain.accessPolicies = Lazy.any({
      produce: () =>
        this.accessStatements.length === 0
          ? undefined
          : new PolicyDocument({ statements: this.accessStatements }).toJSON(),
    });

    new CfnOutput(this, 'DomainEndpoint', {
      value: this.domain.domainEndpoint,
      description: 'OpenSearch domain endpoint (HTTPS, IAM-signed requests)',
      exportName: `spur-${config.envName}-search-endpoint`,
    });
    new CfnOutput(this, 'DomainArn', {
      value: this.domain.domainArn,
      description: 'OpenSearch domain ARN',
      exportName: `spur-${config.envName}-search-domain-arn`,
    });
  }

  /**
   * Lets a role call the domain's HTTP API: an identity policy on the role, and a statement
   * naming the role in the domain's resource policy (REQ-SEC-011). A role from another stack
   * must have a fixed `roleName`, so the resource policy can name it without a reference back
   * into that stack (which would make the two stacks depend on each other).
   */
  grantReadWrite(role: IRole): void {
    const domainResources = `arn:${Aws.PARTITION}:es:${this.region}:${this.account}:domain/${this.domainName}/*`;
    this.accessStatements.push(
      new PolicyStatement({
        effect: Effect.ALLOW,
        principals: [new ArnPrincipal(this.principalArnOf(role))],
        actions: [...SEARCH_HTTP_ACTIONS],
        resources: [domainResources],
      }),
    );
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [...SEARCH_HTTP_ACTIONS],
        resources: [this.domain.domainArn, `${this.domain.domainArn}/*`],
      }),
    );
  }

  /**
   * Lets a role run queries only (the API, WP-602b): the read actions on `<index>/_search`, the
   * one path the API's search port calls (artifact search and stats), in the role's policy and in
   * the domain's resource policy. Writes stay with `grantReadWrite` (the indexer).
   */
  grantSearch(role: IRole): void {
    const base = `arn:${Aws.PARTITION}:es:${this.region}:${this.account}:domain/${this.domainName}`;
    this.accessStatements.push(
      new PolicyStatement({
        effect: Effect.ALLOW,
        principals: [new ArnPrincipal(this.principalArnOf(role))],
        actions: [...SEARCH_READ_ACTIONS],
        resources: [`${base}/*/_search`],
      }),
    );
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [...SEARCH_READ_ACTIONS],
        resources: [`${this.domain.domainArn}/*/_search`],
      }),
    );
  }

  /**
   * Lets a role install the index template and the ISM policy (`migrate`, WP-606): GET and PUT
   * on those two paths only, in the role's policy and in the domain's resource policy. No
   * document, index or `_bulk` access.
   */
  grantBootstrap(role: IRole): void {
    const base = `arn:${Aws.PARTITION}:es:${this.region}:${this.account}:domain/${this.domainName}`;
    this.accessStatements.push(
      new PolicyStatement({
        effect: Effect.ALLOW,
        principals: [new ArnPrincipal(this.principalArnOf(role))],
        actions: [...SEARCH_BOOTSTRAP_ACTIONS],
        resources: SEARCH_BOOTSTRAP_PATHS.map((path) => `${base}/${path}`),
      }),
    );
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [...SEARCH_BOOTSTRAP_ACTIONS],
        resources: SEARCH_BOOTSTRAP_PATHS.map((path) => `${this.domain.domainArn}/${path}`),
      }),
    );
  }

  private principalArnOf(role: IRole): string {
    if (Stack.of(role) === this || !Token.isUnresolved(role.roleArn)) return role.roleArn;
    const roleName = (role.node.defaultChild as CfnRole | undefined)?.roleName;
    if (roleName !== undefined && !Token.isUnresolved(roleName)) {
      return `arn:${Aws.PARTITION}:iam::${this.account}:role/${roleName}`;
    }
    throw new Error(
      `grantReadWrite: role ${role.node.path} is in another stack and needs a fixed roleName`,
    );
  }
}
