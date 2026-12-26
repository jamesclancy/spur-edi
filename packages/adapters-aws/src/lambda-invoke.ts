import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { LambdaInvoke } from './channel-test.ts';

/** The part of the SDK client the invoke uses; tests pass a recording fake. */
export interface LambdaSender {
  send(command: InvokeCommand): Promise<{ Payload?: Uint8Array; FunctionError?: string }>;
}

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
  const client: LambdaSender =
    options.client ??
    new LambdaClient({ region: options.region, maxAttempts: options.maxAttempts ?? 2 });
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
