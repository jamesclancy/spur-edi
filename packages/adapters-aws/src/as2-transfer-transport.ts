import {
  DescribeConnectorCommand,
  StartFileTransferCommand,
  TransferClient,
} from '@aws-sdk/client-transfer';
import {
  type As2ConnectorInfo,
  type As2SendHints,
  type As2Transport,
  ChannelFailure,
} from '@spur/channels';
import { SpurError } from '@spur/domain';
import { withStopSignal } from './stop-signal.ts';

// WP-407, Q-050: the `as2` channel's Transfer Family transport on AWS SDK v3. Transfer Family
// does the AS2 protocol work (signing, encryption, MDN); Spur only starts connector transfers of
// objects already stored in the payload bucket and reads connectors for the connection test.

/** Error names Transfer Family and STS use for refused or missing credentials. */
const AUTH_ERRORS = new Set([
  'AccessDeniedException',
  'UnrecognizedClientException',
  'ExpiredTokenException',
  'InvalidSignatureException',
  'CredentialsProviderError',
]);

/** Throttling and service-side failures: the service could not take the request now. */
const UNAVAILABLE_ERRORS = new Set([
  'ThrottlingException',
  'ServiceUnavailableException',
  'InternalServiceError',
]);

/** Requests the service refuses as invalid. */
const REJECTED_ERRORS = new Set([
  'InvalidRequestException',
  'ValidationException',
  'ConflictException',
]);

interface SdkErrorLike {
  name?: unknown;
  $metadata?: { httpStatusCode?: unknown };
}

/**
 * Classifies a Transfer Family SDK failure for `toChannelError` (REQ-CH-005): access denied to an
 * `auth` failure (CHANNEL_AUTH), throttling and service errors to `connect` (CHANNEL_UNREACHABLE),
 * validation errors to `rejected` (CHANNEL_REJECTED), an unknown connector to CONFIG_INVALID.
 * Network errors keep their Node errno code. Never keeps the SDK's message.
 */
export function classifyTransferError(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return error;
  const { name, $metadata } = error as SdkErrorLike;
  const status = $metadata?.httpStatusCode;
  if ((typeof name === 'string' && AUTH_ERRORS.has(name)) || status === 403) {
    return new ChannelFailure('auth');
  }
  if (name === 'ResourceNotFoundException') {
    return new SpurError('CONFIG_INVALID', 'The AS2 connector does not exist');
  }
  if ((typeof name === 'string' && UNAVAILABLE_ERRORS.has(name)) || status === 429) {
    return new ChannelFailure('connect');
  }
  if (typeof name === 'string' && REJECTED_ERRORS.has(name)) return new ChannelFailure('rejected');
  if (typeof status === 'number' && status >= 500) return new ChannelFailure('connect');
  return error;
}

/** The part of the SDK client the transport uses; tests pass a stub. */
export interface TransferSender {
  send(
    command: StartFileTransferCommand | DescribeConnectorCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<unknown>;
}

export interface AwsAs2TransportOptions {
  /** The payload bucket that holds the `out/` objects (section 7). */
  bucket: string;
  region?: string;
  /** SDK attempts per call, including the first. Default 3. */
  maxAttempts?: number;
  /** A client to use instead of a new `TransferClient` (tests). */
  client?: TransferSender;
}

/** `As2Transport` over Transfer Family connectors. */
export class AwsAs2TransferTransport implements As2Transport {
  readonly #client: TransferSender;
  readonly #bucket: string;

  constructor(options: AwsAs2TransportOptions) {
    this.#bucket = options.bucket;
    this.#client =
      options.client ??
      new TransferClient({
        maxAttempts: options.maxAttempts ?? 3,
        ...(options.region === undefined ? {} : { region: options.region }),
      });
  }

  async #call<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw classifyTransferError(error);
    }
  }

  startSend(
    connectorId: string,
    objectKey: string,
    _hints?: As2SendHints,
    signal?: AbortSignal,
  ): Promise<string> {
    return this.#call(async () => {
      const output = (await withStopSignal(signal, (options) =>
        this.#client.send(
          new StartFileTransferCommand({
            ConnectorId: connectorId,
            // SendFilePaths take the `/bucket/key` form.
            SendFilePaths: [`/${this.#bucket}/${objectKey}`],
          }),
          options,
        ),
      )) as { TransferId?: string };
      if (output.TransferId === undefined) {
        throw new SpurError('INTERNAL', 'Transfer Family returned no transfer id');
      }
      return output.TransferId;
    });
  }

  describeConnector(connectorId: string): Promise<As2ConnectorInfo> {
    return this.#call(async () => {
      const output = (await this.#client.send(
        new DescribeConnectorCommand({ ConnectorId: connectorId }),
      )) as { Connector?: { As2Config?: unknown; Url?: string } };
      const connector = output.Connector;
      if (connector === undefined) {
        throw new SpurError('CONFIG_INVALID', 'The AS2 connector does not exist');
      }
      return {
        connectorId,
        isAs2: connector.As2Config !== undefined,
        ...(connector.Url === undefined ? {} : { url: connector.Url }),
      };
    });
  }
}
