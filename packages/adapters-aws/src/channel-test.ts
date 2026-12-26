import { type Logger, silentLogger } from '@spur/adapters-local';
import { type ChannelTestResult, type TestChannelDeps, testChannel } from '@spur/channels';
import { SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { z } from 'zod';

// Q-725: under `aws` the API runs `testChannel` by invoking the function in the channel subnets,
// which has the fixed egress addresses and the destination policy. This module holds both ends of
// that call: the invoker the API uses and the handler the function exposes. It imports no AWS
// SDK: the invoke call itself is given (Q-726).

/** The `kind` of a connection test request. */
export const CHANNEL_TEST_EVENT = 'spur.channel-test';

/** The compiled channel as the request carries it: settings and the secret ref, never a secret. */
const channelSchema = z.strictObject({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string(),
  direction: z.enum(['in', 'out']),
  type: z.string().min(1),
  settings: z.record(z.string(), z.unknown()),
  secretRef: z.string().min(1).optional(),
  scheduleCron: z.string().optional(),
  timezone: z.string().min(1),
  filenameTemplate: z.string().optional(),
  archive: z.boolean(),
});

/** What the API sends the channel function. */
export const channelTestRequestSchema = z.strictObject({
  kind: z.literal(CHANNEL_TEST_EVENT),
  channel: channelSchema,
});
export type ChannelTestRequest = z.infer<typeof channelTestRequestSchema>;

/** What the function answers: GraphQL `ChannelTestResult`. */
export const channelTestResultSchema = z.strictObject({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative().nullable(),
  errorCode: z.string().nullable(),
  message: z.string().nullable(),
});

/** Runs one connection test, wherever it runs. */
export type ChannelTester = (channel: CompiledChannel) => Promise<ChannelTestResult>;

/**
 * One synchronous Lambda invoke (`RequestResponse`): the JSON payload in, the function's payload
 * out, with `functionError` set when the function threw (Q-726: the client is given).
 */
export type LambdaInvoke = (input: {
  functionName: string;
  payload: string;
}) => Promise<{ payload: string; functionError?: string | undefined }>;

export interface LambdaChannelTesterOptions {
  /** Name or ARN of the channel-subnet function (WP-602). */
  functionName: string;
  invoke: LambdaInvoke;
  logger?: Logger;
}

/** The answer when the function could not run the test; the cause is logged, not returned. */
const COULD_NOT_RUN: ChannelTestResult = {
  ok: false,
  latencyMs: null,
  errorCode: 'INTERNAL',
  message: 'The connection test could not run',
};

/**
 * The API's `testChannel` under `aws` (Q-725, REQ-CH-005): sends the compiled channel to the
 * channel function and returns its validated answer. Never throws: an invoke failure, a function
 * error or a malformed answer is `ok: false` with INTERNAL, logged with the channel id and the
 * failure kind only (REQ-CON-008).
 */
export function createLambdaChannelTester(options: LambdaChannelTesterOptions): ChannelTester {
  const logger = options.logger ?? silentLogger;
  return async (channel) => {
    let failure: string;
    try {
      const request: ChannelTestRequest = {
        kind: CHANNEL_TEST_EVENT,
        channel: channelSchema.parse(channel),
      };
      const output = await options.invoke({
        functionName: options.functionName,
        payload: JSON.stringify(request),
      });
      if (output.functionError === undefined) {
        const parsed = channelTestResultSchema.safeParse(JSON.parse(output.payload));
        if (parsed.success) return parsed.data;
        failure = 'answer';
      } else {
        failure = 'function';
      }
    } catch (error) {
      failure =
        error instanceof SyntaxError
          ? 'answer'
          : error instanceof z.ZodError
            ? 'request'
            : 'invoke';
    }
    logger.warn('channel.test_invoke_failed', { channelId: channel.id, failure });
    return { ...COULD_NOT_RUN };
  };
}

/**
 * The channel function's handler (Q-725): validates the request, then runs `testChannel` with
 * the function's own registry (the `aws` registry with the destination policy) and its own
 * `SecretStore`. A request that is not a connection test throws CONFIG_INVALID.
 */
export function createChannelTestHandler(
  deps: TestChannelDeps,
): (event: unknown) => Promise<ChannelTestResult> {
  return async (event) => {
    const parsed = channelTestRequestSchema.safeParse(event);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', 'Not a channel test request', {
        details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    return testChannel(parsed.data.channel as CompiledChannel, deps);
  };
}
