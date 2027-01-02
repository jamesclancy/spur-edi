import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  type SchedulerClient,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import { cronProblem } from '@spur/domain';
import type { Job } from '@spur/ports';
import { expectSpurError, makeJob } from '@spur/ports/contract';
import cron from 'node-cron';
import { describe, expect, it } from 'vitest';
import { EventBridgeScheduleStore, scheduleNameOf, toSchedulerCron } from '../src/index.ts';

// Cron conversion, naming and request shapes with a hand-written client fake (Q-697); the
// ScheduleStore contract suite runs against moto in test/int/moto-contracts.int.test.ts.

const OPTIONS = {
  groupName: 'spur-test',
  ingestQueueArn: 'arn:aws:sqs:eu-west-1:123456789012:spur-test-ingest',
  roleArn: 'arn:aws:iam::123456789012:role/spur-test-scheduler',
};

const awsError = (name: string, status?: number) =>
  Object.assign(new Error('echoes the request'), {
    name,
    $metadata: status === undefined ? {} : { httpStatusCode: status },
  });

function storeWith(respond: (command: unknown) => unknown) {
  const sent: unknown[] = [];
  const client = {
    send: async (command: unknown) => {
      sent.push(command);
      const result = respond(command);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as SchedulerClient;
  return { store: new EventBridgeScheduleStore({ client, ...OPTIONS }), sent };
}

describe('EventBridge Scheduler cron conversion (WP-604)', () => {
  it('Q-289 AC4 every cron the engine schedule tests use converts', () => {
    expect(toSchedulerCron('*/5 * * * *')).toBe(
      'cron(0,5,10,15,20,25,30,35,40,45,50,55 * * * ? *)',
    );
    expect(toSchedulerCron('*/1 * * * *')).toBe('cron(* * * * ? *)');
    expect(toSchedulerCron('0 * * * *')).toBe('cron(0 * * * ? *)');
    expect(toSchedulerCron('2 * * * *')).toBe('cron(2 * * * ? *)');
  });

  it('Q-289 AC4 the contract suite crons and day fields convert like node-cron reads them', () => {
    expect(toSchedulerCron('*/15 * * * *')).toBe('cron(0,15,30,45 * * * ? *)');
    expect(toSchedulerCron('0 6 * * 1-5')).toBe('cron(0 6 ? * MON-FRI *)');
    expect(toSchedulerCron('30 8 1,15 * *')).toBe('cron(30 8 1,15 * ? *)');
    expect(toSchedulerCron('0 0 * jan-mar sun')).toBe('cron(0 0 ? 1-3 SUN *)');
    expect(toSchedulerCron('0 0 * * 5-7')).toBe('cron(0 0 ? * SUN,FRI,SAT *)');
    expect(toSchedulerCron('0 0 * * 0,7')).toBe('cron(0 0 ? * SUN *)');
    expect(toSchedulerCron('10-20/5 9-17 * * MON,wed')).toBe('cron(10,15,20 9-17 ? * MON,WED *)');
    expect(toSchedulerCron('0 9 * january-march monday')).toBe('cron(0 9 ? 1-3 MON *)');
    expect(toSchedulerCron('0 0 * * 0-6')).toBe('cron(0 0 * * ? *)');
    // Reversed ranges wrap, as node-cron reads them.
    expect(toSchedulerCron('58-1 * * * *')).toBe('cron(0,1,58,59 * * * ? *)');
    expect(toSchedulerCron('0 0 * * fri-sun')).toBe('cron(0 0 ? * SUN,FRI,SAT *)');
    expect(toSchedulerCron('0 0 * * 7-0')).toBe('cron(0 0 ? * SUN *)');
    expect(toSchedulerCron('0 22-2 * * *')).toBe('cron(0 0-2,22,23 * * ? *)');
  });

  it('Q-289 AC4 a cron Scheduler cannot express is CONFIG_INVALID', () => {
    for (const cron of [
      'every minute',
      '0 0 1 * 1',
      '0 0 0 * * *',
      '0 0 L * *',
      '0 0 * * 1#2',
      '@daily',
      '60 * * * *',
      '*/0 * * * *',
      '1-2-3 * * * *',
      '0 0 * foo *',
      '0 12 5/10 * *',
      '5/15 * * * *',
    ]) {
      expect(() => toSchedulerCron(cron), cron).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    }
  });

  it('Q-289 AC4 the converter accepts exactly the crons node-cron accepts, in these forms', () => {
    // Every form the converter handles, and nearby ones it refuses: the two must agree, so a cron
    // never runs under one runtime and fails under the other.
    const forms = [
      '*/5 * * * *',
      '*/1 * * * *',
      '0 * * * *',
      '2 * * * *',
      '*/15 * * * *',
      '0 6 * * 1-5',
      '30 8 1,15 * *',
      '0 0 * jan-mar sun',
      '0 9 * january-march monday',
      '0 0 * * 5-7',
      '0 0 * * 0,7',
      '10-20/5 9-17 * * MON,wed',
      '0 0 * * 0-6',
      '0 12 5/10 * *',
      '5/15 * * * *',
      '60 * * * *',
      '5-1 * * * *',
      '58-1/2 * * * *',
      '0 0 * * fri-sun',
      '0 0 * * 7-0',
      '0 0 31-1 * *',
      '0 0 * foo *',
      '0 0 * * 8',
      '0 0 0 * *',
      '1-2-3 * * * *',
      '*/0 * * * *',
      'every minute',
    ];
    for (const form of forms) {
      let converted = true;
      try {
        toSchedulerCron(form);
      } catch {
        converted = false;
      }
      expect(converted, form).toBe(cron.validate(form));
    }
    // node-cron extensions the converter refuses on purpose (seconds, L, W, #): refused, never
    // accepted with another meaning.
    for (const form of ['0 0 0 * * *', '0 0 L * *', '0 0 15W * *', '0 0 * * 1#2']) {
      expect(cron.validate(form), form).toBe(true);
      expect(() => toSchedulerCron(form), form).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    }
  });

  it('WP-855 AC2 cronProblem passes for node-cron only what node-cron accepts', () => {
    const accepted = [
      '*/5 * * * *',
      '05 06 * * *',
      '0 0 1 * 1',
      '0 0 * jan-mar sun',
      '58-1 * * * *',
      '* * * * * *',
      '*/10 0 6 * * 1-5',
      ' */5  * * * * ',
      '0 0 29 2 *',
      '0 0 31 4,5 *',
    ];
    for (const form of accepted) {
      expect(cronProblem(form, 'node-cron'), form).toBeUndefined();
      expect(cron.validate(form), form).toBe(true);
    }
    const refused = [
      'every 5 minutes',
      '60 * * * * *',
      '60 * * * *',
      '* * * *',
      '',
      '*/5\t* * * *',
      '*/5 * * * *\n',
      '0 0 31 2 *',
      '0 0 31 4,6 *',
      '0 0 0 30 2 *',
      '0 0 31 2 1',
    ];
    for (const form of refused) {
      expect(cronProblem(form, 'node-cron'), form).toBeDefined();
      expect(cron.validate(form), form).toBe(false);
    }
  });

  it('WP-855 AC3 cronProblem passes for eventbridge exactly what the converter converts', () => {
    for (const form of ['*/5 * * * *', '0 0 * * fri-sun', '* * * * * *', '0 0 1 * 1', '@daily']) {
      let converted = true;
      try {
        toSchedulerCron(form);
      } catch {
        converted = false;
      }
      expect(cronProblem(form, 'eventbridge') === undefined, form).toBe(converted);
    }
  });

  it('AC4 schedule names are deterministic and valid Scheduler names', () => {
    const id = 'poll-0b9e6c1e-5f43-5b8e-9d3a-2f6a7b8c9d0e';
    expect(scheduleNameOf(id)).toBe(id);
    for (const odd of ['a/b', 'x'.repeat(65), 'h.short', 'route 1']) {
      const name = scheduleNameOf(odd);
      expect(name).toMatch(/^h\.[0-9a-f]{62}$/);
      expect(scheduleNameOf(odd)).toBe(name);
    }
    expect(scheduleNameOf('a/b')).not.toBe(scheduleNameOf('a/c'));
  });
});

describe('EventBridgeScheduleStore requests (WP-604)', () => {
  const job: Job = makeJob(1);

  it('Q-289 AC4 a schedule targets the ingest queue with the job JSON, role and time zone', async () => {
    const { store, sent } = storeWith(() => ({}));
    await store.upsert('route-1', '0 6 * * 1-5', 'America/New_York', job);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(UpdateScheduleCommand);
    expect((sent[0] as UpdateScheduleCommand).input).toEqual({
      Name: 'route-1',
      GroupName: 'spur-test',
      Description: JSON.stringify({ id: 'route-1', cron: '0 6 * * 1-5' }),
      ScheduleExpression: 'cron(0 6 ? * MON-FRI *)',
      ScheduleExpressionTimezone: 'America/New_York',
      FlexibleTimeWindow: { Mode: 'OFF' },
      State: 'ENABLED',
      Target: {
        Arn: OPTIONS.ingestQueueArn,
        RoleArn: OPTIONS.roleArn,
        Input: JSON.stringify(job),
      },
    });
  });

  it('REQ-ARC-003 AC3 upsert creates an absent schedule and updates after a create race', async () => {
    let updates = 0;
    const created = storeWith((c) =>
      c instanceof UpdateScheduleCommand ? awsError('ResourceNotFoundException', 404) : {},
    );
    await created.store.upsert('route-1', '* * * * *', 'UTC', job);
    expect(created.sent.map((c) => c?.constructor.name)).toEqual([
      'UpdateScheduleCommand',
      'CreateScheduleCommand',
    ]);
    const raced = storeWith((c) => {
      if (c instanceof UpdateScheduleCommand && updates++ === 0) {
        return awsError('ResourceNotFoundException', 404);
      }
      if (c instanceof CreateScheduleCommand) return awsError('ConflictException', 409);
      return {};
    });
    await raced.store.upsert('route-1', '* * * * *', 'UTC', job);
    expect(raced.sent.map((c) => c?.constructor.name)).toEqual([
      'UpdateScheduleCommand',
      'CreateScheduleCommand',
      'UpdateScheduleCommand',
    ]);
  });

  it('REQ-ARC-003 AC3 remove deletes by name, and an unknown id is a no-op', async () => {
    const { store, sent } = storeWith(() => awsError('ResourceNotFoundException', 404));
    await store.remove('route-unknown');
    expect(sent[0]).toBeInstanceOf(DeleteScheduleCommand);
    expect((sent[0] as DeleteScheduleCommand).input).toEqual({
      Name: 'route-unknown',
      GroupName: 'spur-test',
    });
    const failing = storeWith(() => awsError('ThrottlingException', 429));
    await expect(failing.store.remove('route-1')).rejects.toMatchObject({
      code: 'INTERNAL',
      retryable: true,
    });
  });

  it('REQ-CON-003 invalid input never reaches Scheduler', async () => {
    const { store, sent } = storeWith(() => ({}));
    await expectSpurError(store.upsert('r', '0 0 1 * 1', 'UTC', job), 'CONFIG_INVALID');
    await expectSpurError(store.upsert('r', '* * * * *', 'Mars/Olympus', job), 'CONFIG_INVALID');
    await expectSpurError(
      store.upsert('r', '* * * * *', 'UTC', { ...job, attempt: -1 }),
      'CONFIG_INVALID',
    );
    await expectSpurError(store.upsert('', '* * * * *', 'UTC', job), 'CONFIG_INVALID');
    // JSON escapes can push the description past Scheduler's 512 characters.
    await expectSpurError(
      store.upsert('\u0001'.repeat(100), '* * * * *', 'UTC', job),
      'CONFIG_INVALID',
    );
    expect(sent).toEqual([]);
  });

  it('REQ-CON-004 Scheduler failures are classified as in Q-019', async () => {
    const cases: [Error, string][] = [
      [awsError('ValidationException', 400), 'CONFIG_INVALID'],
      [awsError('AccessDeniedException', 403), 'INTERNAL'],
      [awsError('InternalServerException', 500), 'INTERNAL'],
    ];
    for (const [failure, code] of cases) {
      const { store } = storeWith(() => failure);
      await expectSpurError(store.upsert('r', '* * * * *', 'UTC', job), code);
    }
    expect(
      () =>
        new EventBridgeScheduleStore({ client: {} as SchedulerClient, ...OPTIONS, roleArn: 'r' }),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
});
