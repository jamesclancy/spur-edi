import {
  CreateAgreementCommand,
  DeleteAgreementCommand,
  StartFileTransferCommand,
} from '@aws-sdk/client-transfer';
import { ChannelFailure } from '@spur/channels';
import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  classifyTransferError,
  createAs2TwinTransfer,
  type TransferTwinSender,
} from '../src/index.ts';

const SERVER = 's-0123456789abcdef0';
const AGREEMENT = 'a-0123456789abcdef0';
const CONNECTOR = 'c-0123456789abcdef0';

const sdkError = (name: string, status?: number) =>
  Object.assign(new Error(`${name} with details that must not leak`), {
    name,
    ...(status === undefined ? {} : { $metadata: { httpStatusCode: status } }),
  });

function stubClient(reply: unknown, fail?: Error): TransferTwinSender & { commands: unknown[] } {
  const commands: unknown[] = [];
  return {
    commands,
    async send(command) {
      commands.push(command);
      if (fail !== undefined) throw fail;
      return reply;
    },
  };
}

describe('WP-608h Transfer Family helper of the as2 twin', () => {
  it('WP-608h deliverable 1 REQ-CH-010 starts one transfer on the connector for the given S3 paths', async () => {
    const client = stubClient({ TransferId: 't-1' });
    const transfer = createAs2TwinTransfer({ client });
    expect(await transfer.startTransfer(CONNECTOR, ['/drop-bucket/drop/s-1/po.x12'])).toBe('t-1');
    expect(client.commands).toHaveLength(1);
    const command = client.commands[0] as StartFileTransferCommand;
    expect(command).toBeInstanceOf(StartFileTransferCommand);
    expect(command.input).toEqual({
      ConnectorId: CONNECTOR,
      SendFilePaths: ['/drop-bucket/drop/s-1/po.x12'],
    });
  });

  it('WP-608h deliverable 1 Q-884 creates an active agreement with both profiles, the base directory and the access role, and deletes it', async () => {
    const client = stubClient({ AgreementId: AGREEMENT });
    const transfer = createAs2TwinTransfer({ client });
    const id = await transfer.createAgreement({
      serverId: SERVER,
      localProfileId: 'p-0123456789abcdef1',
      partnerProfileId: 'p-0123456789abcdef2',
      baseDirectory: '/spur-staging-payloads/t/tenant/inbox/channel',
      accessRole: 'arn:aws:iam::123456789012:role/spur-staging-transfer-access',
      description: 'spur-holdout s-1',
    });
    expect(id).toBe(AGREEMENT);
    await transfer.deleteAgreement(SERVER, AGREEMENT);
    const [create, del] = client.commands as [CreateAgreementCommand, DeleteAgreementCommand];
    expect(create).toBeInstanceOf(CreateAgreementCommand);
    expect(create.input).toEqual({
      ServerId: SERVER,
      LocalProfileId: 'p-0123456789abcdef1',
      PartnerProfileId: 'p-0123456789abcdef2',
      BaseDirectory: '/spur-staging-payloads/t/tenant/inbox/channel',
      AccessRole: 'arn:aws:iam::123456789012:role/spur-staging-transfer-access',
      Description: 'spur-holdout s-1',
      Status: 'ACTIVE',
    });
    expect(del).toBeInstanceOf(DeleteAgreementCommand);
    expect(del.input).toEqual({ ServerId: SERVER, AgreementId: AGREEMENT });
  });

  it('WP-608h deliverable 1 deleting an agreement that is gone already succeeds', async () => {
    const transfer = createAs2TwinTransfer({
      client: stubClient({}, sdkError('ResourceNotFoundException', 400)),
    });
    await expect(transfer.deleteAgreement(SERVER, AGREEMENT)).resolves.toBeUndefined();
  });

  it('WP-608h AC4 errors are classified as the as2 transfer transport classifies them, without the SDK message', async () => {
    const cases: [Error, string][] = [
      [sdkError('AccessDeniedException', 400), 'auth'],
      [sdkError('ThrottlingException', 400), 'connect'],
      [sdkError('ServiceUnavailableException', 503), 'connect'],
      [sdkError('InvalidRequestException', 400), 'rejected'],
      [sdkError('ResourceExistsException', 409), ''],
    ];
    for (const [error, kind] of cases) {
      const expected = classifyTransferError(error);
      for (const work of [
        (t: ReturnType<typeof createAs2TwinTransfer>) => t.startTransfer(CONNECTOR, ['/b/k']),
        (t: ReturnType<typeof createAs2TwinTransfer>) =>
          t.createAgreement({
            serverId: SERVER,
            localProfileId: 'p-0123456789abcdef1',
            partnerProfileId: 'p-0123456789abcdef2',
            baseDirectory: '/b/p',
            accessRole: 'arn:aws:iam::123456789012:role/r',
            description: 'd',
          }),
        (t: ReturnType<typeof createAs2TwinTransfer>) => t.deleteAgreement(SERVER, AGREEMENT),
      ]) {
        const caught = await work(createAs2TwinTransfer({ client: stubClient({}, error) })).then(
          () => undefined,
          (e: unknown) => e,
        );
        if (kind === '') {
          // Unknown names pass through unchanged, as the transport leaves them.
          expect(caught).toBe(error);
          continue;
        }
        expect(caught).toBeInstanceOf(ChannelFailure);
        expect((caught as ChannelFailure).kind).toBe(kind);
        expect((caught as ChannelFailure).kind).toBe((expected as ChannelFailure).kind);
        expect(String((caught as Error).message)).not.toContain('must not leak');
      }
    }
    // An unknown connector or server is CONFIG_INVALID, as the transport says.
    const missing = await createAs2TwinTransfer({
      client: stubClient({}, sdkError('ResourceNotFoundException', 400)),
    })
      .startTransfer(CONNECTOR, ['/b/k'])
      .catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(SpurError);
    expect((missing as SpurError).code).toBe('CONFIG_INVALID');
  });

  it('WP-608h deliverable 1 an answer without an id is INTERNAL', async () => {
    const transfer = createAs2TwinTransfer({ client: stubClient({}) });
    await expect(transfer.startTransfer(CONNECTOR, ['/b/k'])).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });
});
