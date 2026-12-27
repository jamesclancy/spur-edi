import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type TableDefinition, TRACKING_TABLE } from '@spur/tracking';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { buildSpurApp, SPUR_APP_CONTEXT } from '../src/app.ts';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import {
  DUMMY_ACCOUNTS,
  ENVIRONMENT_NAMES,
  stubFunctionCode,
  stubTaskImage,
  stubWebCode,
  synthEnvironment,
} from './synth.ts';

type Resource = { Properties: Record<string, unknown>; DeletionPolicy?: string };

const srcDir = fileURLToPath(new URL('../src', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : [],
  );
}

/** What the CloudFormation table must hold, derived from the one definition in packages/tracking. */
function expectedFromDefinition(definition: TableDefinition = TRACKING_TABLE) {
  const keyNames = [
    definition.partitionKey,
    definition.sortKey,
    ...definition.indexes.flatMap((i) => [i.partitionKey, i.sortKey]),
  ];
  return {
    KeySchema: [
      { AttributeName: definition.partitionKey, KeyType: 'HASH' },
      { AttributeName: definition.sortKey, KeyType: 'RANGE' },
    ],
    AttributeDefinitions: [...new Set(keyNames)]
      .map((n) => ({ AttributeName: n, AttributeType: definition.attributeType }))
      .sort((a, b) => a.AttributeName.localeCompare(b.AttributeName)),
    GlobalSecondaryIndexes: definition.indexes
      .map((i) => ({
        IndexName: i.name,
        KeySchema: [
          { AttributeName: i.partitionKey, KeyType: 'HASH' },
          { AttributeName: i.sortKey, KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: i.projection },
      }))
      .sort((a, b) => a.IndexName.localeCompare(b.IndexName)),
    TimeToLiveSpecification: { AttributeName: definition.ttlAttribute, Enabled: true },
    StreamSpecification: { StreamViewType: definition.stream },
    BillingMode: definition.billingMode,
    PointInTimeRecoverySpecification: {
      PointInTimeRecoveryEnabled: definition.pointInTimeRecovery,
    },
  };
}

describe.each(ENVIRONMENT_NAMES)('tracking stack (%s)', (name) => {
  function table(): [string, Resource] {
    const { tracking } = synthEnvironment(name).templates;
    const tables = Object.entries(tracking.findResources('AWS::DynamoDB::Table')) as [
      string,
      Resource,
    ][];
    expect(tables).toHaveLength(1);
    return tables[0] as [string, Resource];
  }

  function actualTable() {
    const [, resource] = table();
    const props = resource.Properties;
    const actual = {
      KeySchema: props.KeySchema,
      AttributeDefinitions: [...(props.AttributeDefinitions as { AttributeName: string }[])].sort(
        (a, b) => a.AttributeName.localeCompare(b.AttributeName),
      ),
      GlobalSecondaryIndexes: (
        props.GlobalSecondaryIndexes as {
          IndexName: string;
          KeySchema: unknown;
          Projection: unknown;
        }[]
      )
        .map(({ IndexName, KeySchema, Projection }) => ({ IndexName, KeySchema, Projection }))
        .sort((a, b) => a.IndexName.localeCompare(b.IndexName)),
      TimeToLiveSpecification: props.TimeToLiveSpecification,
      StreamSpecification: props.StreamSpecification,
      BillingMode: props.BillingMode,
      PointInTimeRecoverySpecification: props.PointInTimeRecoverySpecification,
    };
    return actual;
  }

  it('REQ-TRK-001 CR-035 CR-036 AC5 the synthesized table matches TRACKING_TABLE', () => {
    expect(actualTable()).toEqual(expectedFromDefinition());
  });

  it('REQ-SEC-003 REQ-SEC-004 AC5 the table is encrypted with the environment key', () => {
    const [, resource] = table();
    const sse = resource.Properties.SSESpecification as Record<string, unknown>;
    expect(sse).toMatchObject({ SSEEnabled: true, SSEType: 'KMS' });
    const key = JSON.stringify(sse.KMSMasterKeyId);
    expect(key).toContain('Fn::ImportValue');
    expect(key).toContain(`spur-${name}-keys`);
  });

  it('NFR-12 AC5 the table is retained and deletion-protected outside test', () => {
    const [, resource] = table();
    expect(resource.DeletionPolicy).toBe(name === 'test' ? 'Delete' : 'Retain');
    expect(resource.Properties.DeletionProtectionEnabled).toBe(name !== 'test');
  });

  it('section 6 deliverable 6 exports the table name and stream ARN', () => {
    const { tracking } = synthEnvironment(name).templates;
    const outputs = tracking.findOutputs('*') as Record<string, { Export?: { Name: string } }>;
    expect(outputs.TableName?.Export?.Name).toBe(`spur-${name}-tracking-table-name`);
    expect(outputs.TableArn?.Export?.Name).toBe(`spur-${name}-tracking-table-arn`);
    expect(outputs.StreamArn?.Export?.Name).toBe(`spur-${name}-tracking-stream-arn`);
  });
});

describe('REQ-TRK-001 CR-035 CR-036 AC5 the stack follows the definition', () => {
  it('REQ-TRK-001 AC5 a GSI added to TRACKING_TABLE appears in a fresh synth', () => {
    const indexes = TRACKING_TABLE.indexes as TableDefinition['indexes'][number][];
    const first = indexes[0] as TableDefinition['indexes'][number];
    // A new index in packages/tracking, as CR-035 added GSI5; removed again in finally.
    indexes.push({ ...first, name: 'GSI9' as never, partitionKey: 'GSI9PK', sortKey: 'GSI9SK' });
    try {
      const app = new App({
        outdir: mkdtempSync(join(tmpdir(), 'b601b-gsi-')),
        context: { ...SPUR_APP_CONTEXT },
      });
      const stacks = buildSpurApp(
        app,
        loadEnvironmentConfig('test', { account: DUMMY_ACCOUNTS.test }),
        { functionCode: stubFunctionCode, webCode: stubWebCode, taskImage: stubTaskImage },
      );
      const table = Object.values(
        Template.fromStack(stacks.tracking).findResources('AWS::DynamoDB::Table'),
      )[0] as Resource;
      const props = table.Properties;
      const names = (props.GlobalSecondaryIndexes as { IndexName: string }[]).map(
        (i) => i.IndexName,
      );
      expect(names).toContain('GSI9');
      expect(names).toHaveLength(indexes.length);
      expect(props.AttributeDefinitions).toContainEqual({
        AttributeName: 'GSI9PK',
        AttributeType: 'S',
      });
    } finally {
      indexes.pop();
    }
    expect(TRACKING_TABLE.indexes.map((i) => i.name)).not.toContain('GSI9');
  });
});

describe('REQ-TRK-001 AC5 key strings', () => {
  it('REQ-TRK-001 AC5 no key or index name is typed in infra/cdk/src', () => {
    const offenders = sourceFiles(srcDir).filter((file) =>
      /['"`](PK|SK|GSI\d+(PK|SK)?|ttl)['"`]|T#/.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
