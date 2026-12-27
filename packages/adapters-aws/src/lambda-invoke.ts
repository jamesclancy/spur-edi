import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { SpurError } from '@spur/domain';
import type { LambdaInvoke } from './channel-test.ts';

/** The part of the SDK client the invoke uses; tests pass a recording fake. */
export interface LambdaSender {
  send(
    command: InvokeCommand,
  ): Promise<{ Payload?: Uint8Array; FunctionError?: string; StatusCode?: number }>;
}

/** One asynchronous Lambda invoke (`Event`): resolves once Lambda has queued the event. */
export type LambdaEventInvoke = (input: { functionName: string; payload: string }) => Promise<void>;

export interface AwsLambdaInvokeOptions {
  region: string;
  /** A client to use instead of a new `LambdaClient` (tests). */
  client?: LambdaSender;
  /** SDK attempts per call, including the first. Default 2. */
  maxAttempts?: number;
}

/**
 * `LambdaInvoke` on the Lambda `Invoke` API (Q-726): one synchronous `RequestResponse` call, with
 * the region only, so the AWS endpoint and the function's role are used (section 4). The payload
 * goes as UTF-8 JSON; `FunctionError` comes back when the function threw.
 */
export function createAwsLambdaInvoke(options: AwsLambdaInvokeOptions): LambdaInvoke {
  return invokeWith(
    options.client ??
      new LambdaClient({ region: options.region, maxAttempts: options.maxAttempts ?? 2 }),
  );
}

/**
 * `LambdaEventInvoke` on the Lambda `Invoke` API (WP-720, Q-750, Q-726): one asynchronous `Event`
 * call, with the region only. Lambda answers 202 once the event is queued; anything else throws
 * INTERNAL, naming the status only.
 */
export function createAwsLambdaEventInvoke(options: AwsLambdaInvokeOptions): LambdaEventInvoke {
  const client =
    options.client ??
    new LambdaClient({ region: options.region, maxAttempts: options.maxAttempts ?? 2 });
  return async ({ functionName, payload }) => {
    const output = await client.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'Event',
        Payload: new TextEncoder().encode(payload),
      }),
    );
    if (output.StatusCode !== 202) {
      throw new SpurError('INTERNAL', 'Lambda did not queue the event', {
        details: { statusCode: output.StatusCode ?? null },
      });
    }
  };
}

function invokeWith(client: LambdaSender): LambdaInvoke {
  return async ({ functionName, payload }) => {
    const output = await client.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'RequestResponse',
        Payload: new TextEncoder().encode(payload),
      }),
    );
    return {
      payload: new TextDecoder().decode(output.Payload ?? new Uint8Array()),
      ...(output.FunctionError === undefined ? {} : { functionError: output.FunctionError }),
    };
  };
}

export interface OperatorLambdaInvokeOptions {
  /** The region; default the SDK's chain (AWS_REGION, the profile). */
  region?: string;
  /** A client to use instead of `operatorLambdaClient` (tests). */
  client?: LambdaSender;
}

/**
 * The client an operator command uses (WP-606b): the default credential and region chains of the
 * person running it, and one attempt, so a slow answer never makes the function run twice.
 */
export function operatorLambdaClient(options: { region?: string }): LambdaClient {
  return new LambdaClient({
    maxAttempts: 1,
    ...(options.region === undefined ? {} : { region: options.region }),
  });
}

/**
 * A synchronous `RequestResponse` invoke for operator commands such as `spur admin create-tenant`
 * (Q-698), with the operator's own AWS credentials: who may invoke is the operator's IAM grant,
 * not the application's.
 */
export function createOperatorLambdaInvoke(
  options: OperatorLambdaInvokeOptions = {},
): LambdaInvoke {
  return invokeWith(options.client ?? operatorLambdaClient(options));
}
