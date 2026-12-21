import { DescribeConnectorCommand, StartFileTransferCommand } from '@aws-sdk/client-transfer';
import { TestClock } from '@spur/adapters-local';
import { ChannelFailure, createAs2OutboundAdapter, toChannelError } from '@spur/channels';
import { describe, expect, it } from 'vitest';
import {
  AwsAs2TransferTransport,
  classifyTransferError,
  type TransferSender,
} from '../src/index.ts';

const TENANT = '0190a8f0-0000-7000-8000-000000000001';
const ARTIFACT = '0190a8f0-0000-7000-8000-0000000000a7';
const OUT_KEY = `t/${TENANT}/out/2026/12/21/${ARTIFACT}`;
const CONNECTOR = 'c-0123456789abcdef0';
const settings = {
  connectorId: CONNECTOR,
  localProfileId: 'p-0123456789abcdef3',
  partnerProfileId: 'p-0123456789abcdef4',
  mdnExpected: true,
};

const sdkError = (name: string, status?: number) =>
  Object.assign(new Error(`${name} with details that must not leak`), {
    name,
    ...(status === undefined ? {} : { $metadata: { httpStatusCode: status } }),
  });

/** A stubbed SDK client: records commands, answers with `reply` or throws `fail`. */
function stubClient(reply: unknown, fail?: Error): TransferSender & { commands: unknown[] } {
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

function adapterWith(client: TransferSender) {
  return createAs2OutboundAdapter({
    transport: new AwsAs2TransferTransport({ bucket: 'spur-dev-payloads', client }),
    resolveObjectKey: async () => OUT_KEY,
  });
}

const clock = new TestClock('2026-12-21T10:00:00.000Z');
const ctx = {
  tenantId: TENANT,
  channel: {
    id: '0190a8f0-0000-7000-8000-0000000000c1',
    code: 'as2',
    name: 'AS2',
    direction: 'out' as const,
    type: 'as2',
    settings: {},
    secretRef: 'channel/as2',
    timezone: 'UTC',
    archive: false,
  },
  runId: '0190a8f0-0000-7000-8000-0000000000f0',
  clock,
  logger: { info() {}, warn() {}, error() {} },
  signal: new AbortController().signal,
};
const file = {
  artifactId: ARTIFACT,
  filename: 'INVOIC_1.edi',
  size: 10,
  sha256: '0'.repeat(64),
  open: async () => {
    throw new Error('the AS2 transport never reads the bytes itself');
  },
};

describe('Transfer Family AS2 transport (WP-407 AC5)', () => {
  it('REQ-CH-010 send starts a connector transfer of the out/ object with the configured connector', async () => {
    const client = stubClient({ TransferId: 'transfer-123' });
    const receipt = await adapterWith(client).send(ctx, file, settings, {});
    expect(receipt).toMatchObject({
      remoteId: 'transfer-123',
      remoteName: 'INVOIC_1.edi',
      bytes: 10,
    });
    expect(client.commands).toHaveLength(1);
    const [command] = client.commands;
    expect(command).toBeInstanceOf(StartFileTransferCommand);
    expect((command as StartFileTransferCommand).input).toEqual({
      ConnectorId: CONNECTOR,
      SendFilePaths: [`/spur-dev-payloads/${OUT_KEY}`],
    });
  });

  it('REQ-CH-005 test describes the connector', async () => {
    const client = stubClient({
      Connector: { As2Config: { LocalProfileId: 'p' }, Url: 'https://x' },
    });
    await expect(adapterWith(client).test(settings, {})).resolves.toMatchObject({ ok: true });
    expect(client.commands[0]).toBeInstanceOf(DescribeConnectorCommand);
    expect((client.commands[0] as DescribeConnectorCommand).input).toEqual({
      ConnectorId: CONNECTOR,
    });
    const sftp = stubClient({ Connector: { SftpConfig: {} } });
    await expect(adapterWith(sftp).test(settings, {})).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it.each([
    ['AccessDeniedException', 403, 'CHANNEL_AUTH'],
    ['ThrottlingException', 400, 'CHANNEL_UNREACHABLE'],
    ['ServiceUnavailableException', 503, 'CHANNEL_UNREACHABLE'],
    ['InternalServiceError', 500, 'CHANNEL_UNREACHABLE'],
    ['InvalidRequestException', 400, 'CHANNEL_REJECTED'],
    ['ValidationException', 400, 'CHANNEL_REJECTED'],
    ['ResourceNotFoundException', 400, 'CONFIG_INVALID'],
  ])('REQ-CH-010 REQ-CH-005 %s maps to %s on send and test', async (name, status, code) => {
    const client = stubClient(undefined, sdkError(name, status));
    const adapter = adapterWith(client);
    const sent = await adapter.send(ctx, file, settings, {}).catch((e: unknown) => e);
    expect(sent).toMatchObject({ code });
    expect((sent as Error).message).not.toContain('must not leak');
    await expect(adapter.test(settings, {})).rejects.toMatchObject({ code });
  });

  it('REQ-CH-005 network errors keep their errno code; unknown errors pass through', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    expect(classifyTransferError(refused)).toBe(refused);
    expect(toChannelError(classifyTransferError(refused))).toMatchObject({
      code: 'CHANNEL_UNREACHABLE',
    });
    expect(classifyTransferError(sdkError('Throttled', 429))).toBeInstanceOf(ChannelFailure);
    const other = sdkError('SomethingElse', 400);
    expect(classifyTransferError(other)).toBe(other);
    expect(classifyTransferError('text')).toBe('text');
  });

  it('REQ-CH-010 a reply without a transfer id is INTERNAL', async () => {
    await expect(adapterWith(stubClient({})).send(ctx, file, settings, {})).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });

  it('REQ-CH-010 builds a real SDK client when none is given', () => {
    expect(new AwsAs2TransferTransport({ bucket: 'b', region: 'us-east-1' })).toBeInstanceOf(
      AwsAs2TransferTransport,
    );
  });
});
