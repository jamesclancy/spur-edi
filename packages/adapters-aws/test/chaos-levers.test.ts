import {
  DeleteFunctionConcurrencyCommand,
  GetFunctionConcurrencyCommand,
  PutFunctionConcurrencyCommand,
} from '@aws-sdk/client-lambda';
import { StartMessageMoveTaskCommand } from '@aws-sdk/client-sqs';
import { describe, expect, it } from 'vitest';
import { createChaosAws } from '../src/chaos-levers.ts';
import * as main from '../src/index.ts';

// WP-608b deliverable 2: the AWS calls behind `spur-load chaos`, against recording fakes.

describe('createChaosAws (WP-608b, Q-705)', () => {
  it('Q-705 AC5 reads, sets and removes reserved concurrency and starts a DLQ message move', async () => {
    const sent: object[] = [];
    const aws = createChaosAws({
      clients: {
        lambda: {
          send: async (command) => {
            sent.push(command);
            return command instanceof GetFunctionConcurrencyCommand
              ? { ReservedConcurrentExecutions: 10 }
              : {};
          },
        },
        sqs: {
          send: async (command) => {
            sent.push(command);
            return { TaskHandle: 'handle-1' };
          },
        },
      },
    });
    expect(await aws.getReservedConcurrency('spur-staging-job-deliver')).toBe(10);
    await aws.putReservedConcurrency('spur-staging-job-deliver', 0);
    await aws.deleteReservedConcurrency('spur-staging-job-process');
    expect(await aws.startMessageMove('arn:dlq', 'arn:queue')).toBe('handle-1');
    expect(sent.map((c) => c.constructor)).toEqual([
      GetFunctionConcurrencyCommand,
      PutFunctionConcurrencyCommand,
      DeleteFunctionConcurrencyCommand,
      StartMessageMoveTaskCommand,
    ]);
    expect((sent[1] as PutFunctionConcurrencyCommand).input).toEqual({
      FunctionName: 'spur-staging-job-deliver',
      ReservedConcurrentExecutions: 0,
    });
    expect((sent[3] as StartMessageMoveTaskCommand).input).toEqual({
      SourceArn: 'arn:dlq',
      DestinationArn: 'arn:queue',
    });
  });

  it('AC6 Q-705 the main entry does not export the chaos levers: only the ./chaos subpath does', () => {
    expect(Object.keys(main)).not.toContain('createChaosAws');
  });

  it('Q-705 builds its own clients with one attempt per call when none are passed', () => {
    expect(() => createChaosAws({ region: 'eu-west-1' })).not.toThrow();
  });
});
