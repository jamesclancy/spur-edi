import { randomUUID } from 'node:crypto';
import { createMemoryTrackingStore } from '@spur/adapters-local';
import { describe, expect, it } from 'vitest';
import { createImportLambda } from '../src/import-lambda.ts';
import {
  failImportRun,
  type ImportJob,
  importRunId,
  inlineImportRunner,
  lambdaImportRunner,
  parseImportJob,
} from '../src/sources/bundle-import-runner.ts';
import { type ImportWorker, importRunnerFor } from '../src/wiring.ts';

// WP-720 deliverables 1 and 2 (Q-750): the import runner seam and the `import` Lambda entry,
// offline. The import itself is covered against Postgres in bundle-import-async.int.test.ts.

const tenantId = randomUUID();
const job = (over: Partial<ImportJob> = {}): ImportJob => ({
  tenantId,
  runId: randomUUID(),
  uploadKey: `t/${tenantId}/uploads/config_bundle/${randomUUID()}`,
  expectedDiffHash: 'a'.repeat(64),
  actorId: randomUUID(),
  ...over,
});

const logger = () => {
  const lines: { level: string; message: string; data?: Record<string, unknown> }[] = [];
  return {
    lines,
    info: (message: string, data?: Record<string, unknown>) =>
      lines.push({ level: 'info', message, ...(data ? { data } : {}) }),
    warn: (message: string, data?: Record<string, unknown>) =>
      lines.push({ level: 'warn', message, ...(data ? { data } : {}) }),
    error: (message: string, data?: Record<string, unknown>) =>
      lines.push({ level: 'error', message, ...(data ? { data } : {}) }),
  };
};

// The `aws` environment of the function, as the API stack sets it; no secret.
const awsEnv: Record<string, string> = {
  SPUR_RUNTIME: 'aws',
  SPUR_ENV: 'development',
  SPUR_AWS_REGION: 'us-east-1',
  SPUR_S3_BUCKET: 'spur-test-payloads',
  SPUR_SQS_INGEST_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-ingest',
  SPUR_SQS_PROCESS_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-process',
  SPUR_SQS_FLUSH_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-flush',
  SPUR_SQS_DELIVER_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-deliver',
  SPUR_SQS_INGEST_ARN: 'arn:aws:sqs:us-east-1:111111111111:spur-test-ingest',
  SPUR_DYNAMODB_TABLE: 'spur-test-tracking',
  SPUR_OPENSEARCH_URL: 'https://search.spur.invalid',
  SPUR_SECRETS_PREFIX: 'spur/test/channels/',
  SPUR_SECRETS_KMS_KEY_ID: 'arn:aws:kms:us-east-1:111111111111:key/stand-in',
  SPUR_SCHEDULE_GROUP: 'spur-test-polls',
  SPUR_SCHEDULER_ROLE_ARN: 'arn:aws:iam::111111111111:role/spur-test-poll-scheduler',
  SPUR_SES_SENDER: 'noreply@test.spur.invalid',
  SPUR_OIDC_ISSUER: 'https://auth.test.spur.invalid',
  SPUR_OIDC_AUDIENCE: 'spur-test',
  SPUR_DATABASE_SECRET_ARN:
    'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/db/b720',
  SPUR_DATABASE_HOST: 'proxy.example.internal',
};
const awsSecrets = {
  send: async () => ({
    SecretString: JSON.stringify({ username: 'spur_app', password: 'pw', port: 5432 }),
  }),
};

describe('WP-720 import runner seam (Q-750)', () => {
  it('WP-720 AC1 REQ-API-009 inline-after-response returns before the import starts', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = inlineImportRunner(async () => {
      order.push('import');
      release();
    });
    expect(await runner.start(job())).toBe('started');
    order.push('response');
    await done;
    expect(order).toEqual(['response', 'import']);
  });

  it('WP-720 inline-after-response logs an import that throws, by code only', async () => {
    const log = logger();
    let settle: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const runner = inlineImportRunner(
      async () => {
        setImmediate(settle);
        throw Object.assign(new Error('secret detail'), { code: 'INTERNAL' });
      },
      { logger: log },
    );
    const j = job();
    await runner.start(j);
    await settled;
    expect(log.lines).toEqual([
      {
        level: 'error',
        message: 'bundle_import.crashed',
        data: { runId: j.runId, code: 'INTERNAL' },
      },
    ]);
    expect(JSON.stringify(log.lines)).not.toContain('secret detail');
  });

  it('WP-720 the waiting inline runner finishes the import before it answers', async () => {
    let ran = false;
    const runner = inlineImportRunner(
      async () => {
        ran = true;
      },
      { wait: true },
    );
    expect(await runner.start(job())).toBe('done');
    expect(ran).toBe(true);
  });

  it('WP-720 Q-750 lambda-event sends the job as one asynchronous invoke of the import function', async () => {
    const sent: { functionName: string; payload: string }[] = [];
    const runner = lambdaImportRunner({
      functionName: 'spur-test-import',
      invoke: async (input) => {
        sent.push(input);
      },
    });
    const j = job();
    expect(await runner.start(j)).toBe('started');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.functionName).toBe('spur-test-import');
    expect(JSON.parse(sent[0]?.payload ?? '')).toEqual(j);
  });

  it('WP-720 AC3 the run id is derived from tenant, upload key and diff hash', () => {
    const j = job();
    const id = importRunId(j.tenantId, j.uploadKey, j.expectedDiffHash);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(importRunId(j.tenantId, j.uploadKey, j.expectedDiffHash)).toBe(id);
    expect(importRunId(j.tenantId, j.uploadKey, 'b'.repeat(64))).not.toBe(id);
    expect(importRunId(randomUUID(), j.uploadKey, j.expectedDiffHash)).not.toBe(id);
  });

  it('WP-720 REQ-CON-003 a job is validated: another tenant upload key or a bad hash is refused', () => {
    expect(parseImportJob(job())).toBeDefined();
    expect(() => parseImportJob(job({ uploadKey: `t/${randomUUID()}/uploads/x/y` }))).toThrow(
      /uploadKey/,
    );
    expect(() => parseImportJob(job({ expectedDiffHash: 'nope' }))).toThrow(/expectedDiffHash/);
    expect(() => parseImportJob({ ...job(), extra: 1 })).toThrow(/CONFIG_INVALID|Unrecognized/);
  });

  it('WP-720 failImportRun ends a running run as error and leaves a finished one alone', async () => {
    const clock = { now: () => new Date('2026-12-27T10:00:00.000Z') };
    const tracking = createMemoryTrackingStore({ clock });
    const j = job();
    await tracking.createRun(tenantId, {
      id: j.runId,
      trigger: 'manual',
      startedAt: clock.now().toISOString(),
    });
    await failImportRun(tracking, clock, tenantId, j.runId);
    expect((await tracking.getRun(tenantId, j.runId))?.status).toBe('error');
    await failImportRun(tracking, clock, tenantId, j.runId);
    expect((await tracking.getRun(tenantId, j.runId))?.status).toBe('error');
    await failImportRun(tracking, clock, tenantId, randomUUID());
  });
});

describe('WP-720 deliverable 2: the import Lambda entry', () => {
  it('WP-720 Q-750 runs the job once per event with the API built on the database secret', async () => {
    const ran: ImportJob[] = [];
    const urls: string[] = [];
    const handler = createImportLambda(awsEnv, {
      logger: logger(),
      secrets: awsSecrets as never,
      build: (source) => {
        urls.push(String(source.SPUR_DATABASE_URL));
        return {
          runImport: async (j: ImportJob) => {
            ran.push(j);
          },
          close: async () => undefined,
        } as unknown as ImportWorker;
      },
      check: async () => undefined,
    });
    const first = job();
    await handler(first);
    await handler(job());
    expect(ran[0]).toEqual(first);
    expect(ran).toHaveLength(2);
    // Built once per container, through RDS Proxy with verified TLS (Q-692).
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('proxy.example.internal');
    expect(urls[0]).toContain('sslmode=verify-full');
  });

  it('WP-720 REQ-CON-003 an event that is not a valid job is refused before the database is opened', async () => {
    let built = 0;
    const handler = createImportLambda(awsEnv, {
      logger: logger(),
      secrets: awsSecrets as never,
      build: () => {
        built += 1;
        return {} as ImportWorker;
      },
    });
    await expect(handler({ tenantId: 'x' })).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(built).toBe(0);
  });

  it('WP-720 Q-692 SPUR_DATABASE_URL is refused in the import function', () => {
    expect(() =>
      createImportLambda({ ...awsEnv, SPUR_DATABASE_URL: 'postgres://u:p@h/d' }, {}),
    ).toThrow(/SPUR_DATABASE_URL/);
  });

  it('WP-720 a database that cannot be opened ends the run as error instead of leaving it running', async () => {
    const failed: string[] = [];
    const handler = createImportLambda(awsEnv, {
      logger: logger(),
      secrets: awsSecrets as never,
      build: () => {
        throw Object.assign(new Error('refused'), { code: '28P01' });
      },
      failRun: async (_tenant, runId) => {
        failed.push(runId);
      },
    });
    const j = job();
    await expect(handler(j)).rejects.toThrow();
    expect(failed).toEqual([j.runId]);
  });
});

describe('WP-720 Q-750 the runner by runtime', () => {
  it('WP-720 local and memory run after the response; aws with the function invokes it; aws without it waits', async () => {
    const ran: string[] = [];
    const execute = async (j: ImportJob) => {
      ran.push(j.runId);
    };
    expect(await importRunnerFor(undefined, logger())(execute).start(job())).toBe('started');
    const waiting = importRunnerFor({ SPUR_AWS_REGION: 'us-east-1' }, logger())(execute);
    expect(await waiting.start(job())).toBe('done');
    expect(ran).toHaveLength(1);
    const lambda = importRunnerFor(
      { SPUR_AWS_REGION: 'us-east-1', SPUR_IMPORT_FUNCTION: 'spur-test-import' },
      logger(),
    )(execute);
    expect(typeof lambda.start).toBe('function');
  });
});

describe('WP-720 the import Lambda entry, opening the worker', () => {
  it('WP-720 P6 note 2 a worker whose login check fails is closed, the run failed and a later event opens again', async () => {
    let closed = 0;
    let builds = 0;
    const failed: string[] = [];
    const handler = createImportLambda(
      {
        ...awsEnv,
        SPUR_DATABASE_SECRET_ARN: `${awsEnv.SPUR_DATABASE_SECRET_ARN}-check`,
        SPUR_DATABASE_CA_FILE: '/var/task/certs/database-ca.pem',
      },
      {
        logger: logger(),
        secrets: awsSecrets as never,
        build: (source) => {
          builds += 1;
          expect(String(source.SPUR_DATABASE_URL)).toContain('sslrootcert=');
          return {
            runImport: async () => undefined,
            close: async () => {
              closed += 1;
            },
          } as unknown as ImportWorker;
        },
        check: async () => {
          if (builds === 1) throw new Error('not yet');
        },
        failRun: async (_tenant, runId) => {
          failed.push(runId);
        },
      },
    );
    const first = job();
    await expect(handler(first)).rejects.toThrow('not yet');
    expect(closed).toBe(1);
    expect(failed).toEqual([first.runId]);
    await handler(job());
    expect(builds).toBe(2);
  });
});
