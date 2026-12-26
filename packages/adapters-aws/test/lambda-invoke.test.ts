import { InvokeCommand } from '@aws-sdk/client-lambda';
import { describe, expect, it } from 'vitest';
import {
  createAwsLambdaInvoke,
  createOperatorLambdaInvoke,
  operatorLambdaClient,
} from '../src/index.ts';

// Q-726: the Lambda invoke behind the aws connection test, against a recording client fake (Q-697).

describe('createAwsLambdaInvoke (Q-726)', () => {
  it('Q-726 Q-725 sends one RequestResponse invoke with the JSON payload and decodes the answer', async () => {
    const sent: InvokeCommand[] = [];
    const invoke = createAwsLambdaInvoke({
      region: 'eu-west-1',
      client: {
        send: async (command) => {
          sent.push(command);
          return { Payload: new TextEncoder().encode('{"ok":true}') };
        },
      },
    });
    const output = await invoke({ functionName: 'spur-test-channel-test', payload: '{"a":1}' });
    expect(output).toEqual({ payload: '{"ok":true}' });
    expect(sent[0]).toBeInstanceOf(InvokeCommand);
    expect(sent[0]?.input).toMatchObject({
      FunctionName: 'spur-test-channel-test',
      InvocationType: 'RequestResponse',
    });
    expect(new TextDecoder().decode(sent[0]?.input.Payload as Uint8Array)).toBe('{"a":1}');
  });

  it('Q-726 a function error comes back as functionError', async () => {
    const invoke = createAwsLambdaInvoke({
      region: 'eu-west-1',
      client: { send: async () => ({ FunctionError: 'Unhandled' }) },
    });
    expect(await invoke({ functionName: 'f', payload: '{}' })).toEqual({
      payload: '',
      functionError: 'Unhandled',
    });
  });

  it('section 4 Q-726 the default client is built with the region only and sends nothing at build', () => {
    expect(typeof createAwsLambdaInvoke({ region: 'eu-west-1' })).toBe('function');
  });
});

describe('createOperatorLambdaInvoke (WP-606b deliverable 3)', () => {
  it('Q-698 sends one RequestResponse invoke to the named function and decodes the answer', async () => {
    const sent: InvokeCommand[] = [];
    const invoke = createOperatorLambdaInvoke({
      client: {
        send: async (command) => {
          sent.push(command);
          return { Payload: new TextEncoder().encode('{"tenantId":"t"}') };
        },
      },
    });
    const output = await invoke({ functionName: 'spur-staging-migrate', payload: '{"a":1}' });
    expect(output).toEqual({ payload: '{"tenantId":"t"}' });
    expect(sent[0]?.input).toMatchObject({
      FunctionName: 'spur-staging-migrate',
      InvocationType: 'RequestResponse',
    });
  });

  it('Q-698 REQ-SEC-005 the operator client makes one attempt, so an API key is never made twice by a retry', async () => {
    const client = operatorLambdaClient({ region: 'eu-west-1' });
    expect(await client.config.maxAttempts()).toBe(1);
    expect(await client.config.region()).toBe('eu-west-1');
    client.destroy();
  });

  it('Q-698 without a region the client is left to the default chain and builds without sending', () => {
    const client = operatorLambdaClient({});
    expect(client).toBeDefined();
    client.destroy();
  });
});
