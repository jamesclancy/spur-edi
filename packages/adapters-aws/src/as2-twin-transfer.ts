import {
  CreateAgreementCommand,
  DeleteAgreementCommand,
  StartFileTransferCommand,
  TransferClient,
} from '@aws-sdk/client-transfer';
import { SpurError } from '@spur/domain';
import { classifyTransferError } from './as2-transfer-transport.ts';

// WP-608h: the Transfer Family calls of the holdout runner's `as2` twin on `--target aws`
// (CR-065 section 3, Q-884). The runner starts the partner connector's transfer of a dropped
// file, and makes and deletes the agreement that writes a scenario's inbound AS2 files into its
// channel's inbox, with the operator's credentials. Failures are classified as the WP-407
// transport classifies them; the SDK's message never reaches the caller.

/** The part of the SDK client the helper uses; tests pass a stub. */
export interface TransferTwinSender {
  send(
    command: StartFileTransferCommand | CreateAgreementCommand | DeleteAgreementCommand,
  ): Promise<unknown>;
}

/** An agreement on a Transfer Family AS2 server (REQ-CH-010). */
export interface As2AgreementInput {
  serverId: string;
  localProfileId: string;
  partnerProfileId: string;
  /** `/<bucket>/<prefix>`: where the server writes the files the agreement receives. */
  baseDirectory: string;
  /** The role Transfer Family assumes to write there. */
  accessRole: string;
  /** Free text that makes a left-over agreement recognisable. */
  description: string;
}

/** What the runner's `as2` twin asks of Transfer Family. */
export interface As2TwinTransfer {
  /** Starts a transfer of S3 objects (`/<bucket>/<key>`) on a connector; returns its id. */
  startTransfer(connectorId: string, sendFilePaths: readonly string[]): Promise<string>;
  /** Creates an active agreement; returns its id. */
  createAgreement(input: As2AgreementInput): Promise<string>;
  /** Deletes an agreement; one that does not exist any more is fine. */
  deleteAgreement(serverId: string, agreementId: string): Promise<void>;
}

export interface As2TwinTransferOptions {
  region?: string;
  /** SDK attempts per call, including the first. Default 3. */
  maxAttempts?: number;
  /** A client to use instead of a new `TransferClient` (tests). */
  client?: TransferTwinSender;
}

const nameOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;

/** The Transfer Family helper of the runner's `as2` twin, on the default credential chain. */
export function createAs2TwinTransfer(options: As2TwinTransferOptions = {}): As2TwinTransfer {
  const client: TransferTwinSender =
    options.client ??
    new TransferClient({
      maxAttempts: options.maxAttempts ?? 3,
      ...(options.region === undefined ? {} : { region: options.region }),
    });
  const call = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw classifyTransferError(error);
    }
  };
  return {
    startTransfer: (connectorId, sendFilePaths) =>
      call(async () => {
        const output = (await client.send(
          new StartFileTransferCommand({
            ConnectorId: connectorId,
            SendFilePaths: [...sendFilePaths],
          }),
        )) as { TransferId?: string };
        if (output.TransferId === undefined) {
          throw new SpurError('INTERNAL', 'Transfer Family returned no transfer id');
        }
        return output.TransferId;
      }),
    createAgreement: (input) =>
      call(async () => {
        const output = (await client.send(
          new CreateAgreementCommand({
            ServerId: input.serverId,
            LocalProfileId: input.localProfileId,
            PartnerProfileId: input.partnerProfileId,
            BaseDirectory: input.baseDirectory,
            AccessRole: input.accessRole,
            Description: input.description,
            Status: 'ACTIVE',
          }),
        )) as { AgreementId?: string };
        if (output.AgreementId === undefined) {
          throw new SpurError('INTERNAL', 'Transfer Family returned no agreement id');
        }
        return output.AgreementId;
      }),
    deleteAgreement: (serverId, agreementId) =>
      call(async () => {
        try {
          await client.send(
            new DeleteAgreementCommand({ ServerId: serverId, AgreementId: agreementId }),
          );
        } catch (error) {
          // Deleted already (a clean-up tried twice): nothing is left.
          if (nameOf(error) !== 'ResourceNotFoundException') throw error;
        }
      }),
  };
}
