import {
  DeleteFunctionConcurrencyCommand,
  GetFunctionConcurrencyCommand,
  LambdaClient,
  PutFunctionConcurrencyCommand,
} from '@aws-sdk/client-lambda';
import { SQSClient, StartMessageMoveTaskCommand } from '@aws-sdk/client-sqs';

/**
 * The AWS calls of the staging chaos levers (WP-608b, Q-705): a function's reserved concurrency,
 * and a DLQ redrive. A person with credentials runs them against test or staging (Q-690); no
 * product code calls them. Only the `@spur/adapters-aws/chaos` subpath exports this module, never
 * the package's main entry, and a test fails when product code imports it (AC6).
 *
 * Least privilege for the operator's role, in test or staging only, never production credentials:
 * - `lambda:GetFunctionConcurrency`, `lambda:PutFunctionConcurrency` and
 *   `lambda:DeleteFunctionConcurrency` on `spur-<env>-poll-channel` and `spur-<env>-job-*`;
 * - `sqs:StartMessageMoveTask`, `sqs:ReceiveMessage`, `sqs:DeleteMessage` and
 *   `sqs:GetQueueAttributes` on `spur-<env>-*-dlq`, and `sqs:SendMessage` on the source queues
 *   `spur-<env>-{ingest,process,flush,deliver}`, with `kms:Decrypt` and `kms:GenerateDataKey` on
 *   the environment key the queues are encrypted with.
 */
export interface ChaosAws {
  /** The function's reserved concurrency; undefined when none is set (it uses the account pool). */
  getReservedConcurrency(functionName: string): Promise<number | undefined>;
  putReservedConcurrency(functionName: string, value: number): Promise<void>;
  deleteReservedConcurrency(functionName: string): Promise<void>;
  /** Moves the DLQ's messages back to the queue they came from; resolves to the task handle. */
  startMessageMove(sourceArn: string, destinationArn: string): Promise<string | undefined>;
}

/** The parts of the SDK clients the levers use; tests pass recording fakes. */
export interface ChaosClients {
  lambda: { send(command: object): Promise<{ ReservedConcurrentExecutions?: number }> };
  sqs: { send(command: object): Promise<{ TaskHandle?: string }> };
}

/**
 * `ChaosAws` over the Lambda and SQS APIs with the operator's own credential and region chains,
 * one attempt per call, so a slow answer never repeats a change.
 */
export function createChaosAws(
  options: { region?: string; clients?: ChaosClients } = {},
): ChaosAws {
  const region = options.region === undefined ? {} : { region: options.region };
  const { lambda, sqs } = options.clients ?? {
    lambda: new LambdaClient({ maxAttempts: 1, ...region }),
    sqs: new SQSClient({ maxAttempts: 1, ...region }),
  };
  return {
    async getReservedConcurrency(FunctionName) {
      const out = await lambda.send(new GetFunctionConcurrencyCommand({ FunctionName }));
      return out.ReservedConcurrentExecutions;
    },
    async putReservedConcurrency(FunctionName, ReservedConcurrentExecutions) {
      await lambda.send(
        new PutFunctionConcurrencyCommand({ FunctionName, ReservedConcurrentExecutions }),
      );
    },
    async deleteReservedConcurrency(FunctionName) {
      await lambda.send(new DeleteFunctionConcurrencyCommand({ FunctionName }));
    },
    async startMessageMove(SourceArn, DestinationArn) {
      const out = await sqs.send(new StartMessageMoveTaskCommand({ SourceArn, DestinationArn }));
      return out.TaskHandle;
    },
  };
}
