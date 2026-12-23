import { mkdtempSync, rmSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry, SpurError } from '@spur/domain';
import type { CompiledChannel, TrackingStore } from '@spur/ports';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AS2_MDN_EVENT_CODE,
  AS2_STUB_MANIFEST,
  type As2StubManifest,
  type As2Transport,
  as2InboundSettingsSchema,
  as2OutboundSettingsSchema,
  createAs2InboundAdapter,
  createAs2OutboundAdapter,
  createLocalAs2Inbox,
  handleAs2Event,
  isPositiveDisposition,
  LocalAs2Transport,
  parseOutboundKey,
  receiveAs2Event,
  registerAs2Channel,
  type StubMdnMode,
  syntheticMdnEvent,
  watchAs2StubInbox,
} from '../src/as2/index.ts';
import { ChannelFailure } from '../src/errors.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { testChannel } from '../src/test-connection.ts';
import type { ChannelCtx, OutgoingFile } from '../src/types.ts';
import {
  CONTRACT_BYTES,
  createReferenceSink,
  createStaticSecretStore,
  describeInboundChannel,
  describeOutboundChannel,
  MemoryS3Server,
  readAll,
} from '../testing/index.ts';
import { CHANNEL_ID, captureLogger, TENANT } from './helpers.ts';

const CONNECTOR = 'c-0123456789abcdef0';
const AGREEMENT = 'a-0123456789abcdef1';
const SERVER = 's-0123456789abcdef2';
const LOCAL_PROFILE = 'p-0123456789abcdef3';
const PARTNER_PROFILE = 'p-0123456789abcdef4';
const ARTIFACT = '0190a8f0-0000-7000-8000-0000000000a7';
const OUT_KEY = `t/${TENANT}/out/2026/12/21/${ARTIFACT}`;

const outSettings = {
  connectorId: CONNECTOR,
  localProfileId: LOCAL_PROFILE,
  partnerProfileId: PARTNER_PROFILE,
};
const inSettings = {
  agreementId: AGREEMENT,
  serverId: SERVER,
  localProfileId: LOCAL_PROFILE,
  partnerProfileId: PARTNER_PROFILE,
};

const folders: string[] = [];
function tempFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'spur-as2-'));
  folders.push(folder);
  return folder;
}
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** File times are real; the clock sits a minute ahead so that minAgeSeconds 0 sees them as old. */
const nearNow = () => new TestClock(new Date(Date.now() + 60_000));

const fileNames = async (folder: string): Promise<string[]> => {
  try {
    return (await readdir(folder, { withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
};

/** Manifests of every stub send to a connector. */
async function manifests(stubRoot: string, connectorId = CONNECTOR): Promise<As2StubManifest[]> {
  const outbox = join(stubRoot, 'outbox', connectorId);
  let transfers: string[];
  try {
    transfers = await readdir(outbox);
  } catch {
    return [];
  }
  return Promise.all(
    transfers.map(
      async (t) =>
        JSON.parse(await readFile(join(outbox, t, AS2_STUB_MANIFEST), 'utf8')) as As2StubManifest,
    ),
  );
}

function outChannel(settings: Record<string, unknown> = outSettings): CompiledChannel {
  return {
    id: CHANNEL_ID,
    code: 'as2-out',
    name: 'AS2 out',
    direction: 'out',
    type: 'as2',
    settings: settings as CompiledChannel['settings'],
    secretRef: 'channel/as2',
    timezone: 'UTC',
    archive: false,
  };
}

function inChannel(settings: Record<string, unknown> = inSettings): CompiledChannel {
  return { ...outChannel(settings), code: 'as2-in', name: 'AS2 in', direction: 'in' };
}

function ctxFor(clock: TestClock): ChannelCtx {
  return {
    tenantId: TENANT,
    channel: outChannel(),
    runId: '0190a8f0-0000-7000-8000-0000000000f0',
    clock,
    logger: captureLogger(),
    signal: new AbortController().signal,
  };
}

function outgoing(
  bytes: Uint8Array,
  filename = 'INVOIC_1.edi',
  artifactId = ARTIFACT,
): OutgoingFile {
  return {
    artifactId,
    filename,
    size: bytes.length,
    sha256: '0'.repeat(64),
    open: async () => Readable.from([Buffer.from(bytes)]),
  };
}

/** Tracking, payload store and stub with one stored outbound file artifact. */
async function outboundWorld(mdn: StubMdnMode = 'positive') {
  const clock = new TestClock('2026-12-21T10:00:00.000Z');
  const stubRoot = tempFolder();
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const logger = captureLogger();
  await blobs.put(OUT_KEY, CONTRACT_BYTES, {
    tenantId: TENANT,
    artifactId: ARTIFACT,
    contentType: 'application/octet-stream',
  });
  await tracking.createArtifact(TENANT, {
    id: ARTIFACT,
    kind: 'file',
    direction: 'out',
    stage: 'sent',
    status: 'ok',
    runId: '0190a8f0-0000-7000-8000-0000000000f1',
    filename: 'INVOIC_1.edi',
    blob: { key: OUT_KEY },
  });
  const transport = new LocalAs2Transport({
    stubRoot,
    blobs,
    clock,
    logger,
    mdn,
    mdnEvents: { tracking, clock, logger },
  });
  const adapter = createAs2OutboundAdapter({ transport, tracking });
  return { clock, stubRoot, tracking, blobs, logger, transport, adapter };
}

const events = async (tracking: TrackingStore) =>
  (await tracking.listEvents(TENANT, ARTIFACT)).items;

describe('as2 settings (WP-407 AC6)', () => {
  it('REQ-CH-010 settings carry Transfer Family ids, with mdnExpected defaulting to true', () => {
    expect(as2OutboundSettingsSchema.parse(outSettings)).toEqual({
      ...outSettings,
      mdnExpected: true,
    });
    expect(as2InboundSettingsSchema.parse(inSettings)).toMatchObject(inSettings);
  });

  it.each([
    ['connectorId', 'a-0123456789abcdef0'],
    ['connectorId', 'c-0123'],
    ['localProfileId', '-----BEGIN CERTIFICATE-----'],
    ['partnerProfileId', 'p-0123456789ABCDEF4'],
  ])('REQ-CH-010 a malformed %s is refused', (field, value) => {
    expect(as2OutboundSettingsSchema.safeParse({ ...outSettings, [field]: value }).success).toBe(
      false,
    );
  });

  it.each([
    ['certificate', '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'],
    ['privateKey', '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----'],
    ['signingCertificate', 'MIIB'],
    ['password', 'hunter2'],
  ])('REQ-CH-010 REQ-DB-006 settings with %s are rejected with CONFIG_INVALID', (field, value) => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    const transport: As2Transport = {
      startSend: async () => 'unused',
      describeConnector: async (connectorId) => ({ connectorId, isAs2: true }),
    };
    registerAs2Channel(registry, { transport, resolveObjectKey: async () => OUT_KEY });
    for (const [direction, base] of [
      ['out', outSettings],
      ['in', inSettings],
    ] as const) {
      expect(() => registry.parseSettings('as2', direction, { ...base, [field]: value })).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    }
    expect(registry.secretFields('as2')).toEqual([]);
  });
});

describe('as2 outbound with the local stub (WP-407 AC1)', () => {
  it('REQ-CH-010 send writes the exact bytes and a manifest to the connector outbox and returns the transfer id', async () => {
    const w = await outboundWorld();
    const settings = as2OutboundSettingsSchema.parse(outSettings);
    const receipt = await w.adapter.send(ctxFor(w.clock), outgoing(CONTRACT_BYTES), settings, {});
    expect(receipt).toMatchObject({ remoteName: 'INVOIC_1.edi', bytes: CONTRACT_BYTES.length });
    expect(receipt.remoteId).toMatch(/^[0-9a-f-]{36}$/);
    const [manifest, ...others] = await manifests(w.stubRoot);
    expect(others).toEqual([]);
    expect(manifest).toMatchObject({
      transferId: receipt.remoteId,
      connectorId: CONNECTOR,
      objectKey: OUT_KEY,
      tenantId: TENANT,
      artifactId: ARTIFACT,
      filename: 'INVOIC_1.edi',
      size: CONTRACT_BYTES.length,
      mdn: 'positive',
    });
    const sent = await readFile(
      join(w.stubRoot, 'outbox', CONNECTOR, receipt.remoteId ?? '', 'INVOIC_1.edi'),
    );
    expect(new Uint8Array(sent)).toEqual(CONTRACT_BYTES);
  });

  it('REQ-CH-010 send reads the stored out/ object, not the file handed in', async () => {
    const w = await outboundWorld();
    const settings = as2OutboundSettingsSchema.parse(outSettings);
    const receipt = await w.adapter.send(
      ctxFor(w.clock),
      outgoing(new Uint8Array([1, 2, 3])),
      settings,
      {},
    );
    const sent = await readFile(
      join(w.stubRoot, 'outbox', CONNECTOR, receipt.remoteId ?? '', 'INVOIC_1.edi'),
    );
    expect(new Uint8Array(sent)).toEqual(CONTRACT_BYTES);
  });

  it('REQ-CH-010 a missing artifact is NOT_FOUND and an object outside out/ is CONFIG_INVALID', async () => {
    const w = await outboundWorld();
    const settings = as2OutboundSettingsSchema.parse(outSettings);
    const other = '0190a8f0-0000-7000-8000-0000000000a8';
    await expect(
      w.adapter.send(ctxFor(w.clock), outgoing(CONTRACT_BYTES, 'X.edi', other), settings, {}),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const inKey = createAs2OutboundAdapter({
      transport: w.transport,
      resolveObjectKey: async () => `t/${TENANT}/in/2026/12/21/${ARTIFACT}`,
    });
    await expect(
      inKey.send(ctxFor(w.clock), outgoing(CONTRACT_BYTES), settings, {}),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    expect(await manifests(w.stubRoot)).toEqual([]);
  });

  it('REQ-CH-010 mdnExpected false sends without an MDN', async () => {
    const w = await outboundWorld();
    const settings = as2OutboundSettingsSchema.parse({ ...outSettings, mdnExpected: false });
    await w.adapter.send(ctxFor(w.clock), outgoing(CONTRACT_BYTES), settings, {});
    expect((await manifests(w.stubRoot))[0]?.mdn).toBe('none');
    expect(await events(w.tracking)).toEqual([]);
  });

  it('REQ-CH-005 transport failures map through toChannelError', async () => {
    const settings = as2OutboundSettingsSchema.parse(outSettings);
    for (const [kind, code] of [
      ['auth', 'CHANNEL_AUTH'],
      ['connect', 'CHANNEL_UNREACHABLE'],
      ['rejected', 'CHANNEL_REJECTED'],
    ] as const) {
      const adapter = createAs2OutboundAdapter({
        transport: {
          startSend: async () => {
            throw new ChannelFailure(kind, 'raw text that must not leak');
          },
          describeConnector: async () => {
            throw new ChannelFailure(kind);
          },
        },
        resolveObjectKey: async () => OUT_KEY,
      });
      const error = await adapter
        .send(
          ctxFor(new TestClock('2026-12-21T10:00:00.000Z')),
          outgoing(CONTRACT_BYTES),
          settings,
          {},
        )
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SpurError);
      expect(error).toMatchObject({ code });
      expect((error as Error).message).not.toContain('must not leak');
      await expect(adapter.test(settings, {})).rejects.toMatchObject({ code });
    }
  });

  it('REQ-CH-005 test describes the connector and refuses one that is not AS2', async () => {
    const settings = as2OutboundSettingsSchema.parse(outSettings);
    const make = (isAs2: boolean) =>
      createAs2OutboundAdapter({
        transport: {
          startSend: async () => 'unused',
          describeConnector: async (connectorId) => ({ connectorId, isAs2 }),
        },
        resolveObjectKey: async () => OUT_KEY,
      });
    await expect(make(true).test(settings, {})).resolves.toMatchObject({ ok: true });
    await expect(make(false).test(settings, {})).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('REQ-CH-005 testChannel on the stub reports latency, and an unknown connector a typed error', async () => {
    const w = await outboundWorld();
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerAs2Channel(registry, {
      transport: new LocalAs2Transport({
        stubRoot: w.stubRoot,
        blobs: w.blobs,
        clock: w.clock,
        logger: w.logger,
        connectors: ['c-0123456789abcdef9'],
      }),
      tracking: w.tracking,
      inbox: createLocalAs2Inbox(w.stubRoot),
    });
    const deps = {
      registry,
      secrets: createStaticSecretStore({ 'channel/as2': {} }),
      clock: w.clock,
    };
    expect(await testChannel(outChannel(), deps)).toMatchObject({
      ok: false,
      errorCode: 'CONFIG_INVALID',
    });
    const known = await testChannel(
      outChannel({ ...outSettings, connectorId: 'c-0123456789abcdef9' }),
      deps,
    );
    expect(known).toMatchObject({ ok: true, errorCode: null });
    expect(known.latencyMs).toBeGreaterThanOrEqual(0);
    expect(await testChannel(inChannel(), deps)).toMatchObject({ ok: true, errorCode: null });
  });
});

describe('as2 MDN recording (WP-407 AC3)', () => {
  it('REQ-CH-010 a synthetic positive MDN appends one info AS2_MDN event and leaves status unchanged', async () => {
    const w = await outboundWorld('positive');
    const before = await w.tracking.getArtifact(TENANT, ARTIFACT);
    const settings = as2OutboundSettingsSchema.parse(outSettings);
    const receipt = await w.adapter.send(ctxFor(w.clock), outgoing(CONTRACT_BYTES), settings, {});
    const recorded = await events(w.tracking);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      level: 'info',
      code: AS2_MDN_EVENT_CODE,
      data: {
        mdnStatus: 'positive',
        transferId: receipt.remoteId,
        messageId: `${receipt.remoteId}@spur-as2-stub`,
        mdnMessageId: `mdn-${receipt.remoteId}@spur-as2-stub`,
      },
    });
    const after = await w.tracking.getArtifact(TENANT, ARTIFACT);
    expect(after).toMatchObject({ status: before?.status, stage: before?.stage });
  });

  it.each([
    ['negative', 'negative'],
    ['failed', 'failed'],
  ] as const)(
    'REQ-CH-010 a %s MDN appends one error CHANNEL_REJECTED event and leaves status unchanged',
    async (mode, mdnStatus) => {
      const w = await outboundWorld(mode);
      const settings = as2OutboundSettingsSchema.parse(outSettings);
      await w.adapter.send(ctxFor(w.clock), outgoing(CONTRACT_BYTES), settings, {});
      const recorded = await events(w.tracking);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        level: 'error',
        code: 'CHANNEL_REJECTED',
        data: { mdnStatus },
      });
      expect(await w.tracking.getArtifact(TENANT, ARTIFACT)).toMatchObject({
        status: 'ok',
        stage: 'sent',
      });
    },
  );

  it('REQ-CH-010 the same event delivered twice appends once', async () => {
    const w = await outboundWorld();
    const event = syntheticMdnEvent({
      mode: 'positive',
      connectorId: CONNECTOR,
      transferId: 'transfer-1',
      objectKey: OUT_KEY,
      bucket: 'local',
      at: w.clock.now(),
    });
    const deps = { tracking: w.tracking, clock: w.clock, logger: w.logger };
    expect(await handleAs2Event(event, deps)).toMatchObject({
      outcome: 'recorded',
      status: 'positive',
    });
    expect(await handleAs2Event(event, deps)).toMatchObject({ outcome: 'duplicate' });
    expect(await events(w.tracking)).toHaveLength(1);
    const second = syntheticMdnEvent({
      mode: 'negative',
      connectorId: CONNECTOR,
      transferId: 'transfer-2',
      objectKey: OUT_KEY,
      bucket: 'local',
      at: w.clock.now(),
    });
    expect(await handleAs2Event(second, deps)).toMatchObject({
      outcome: 'recorded',
      status: 'negative',
    });
    expect(await events(w.tracking)).toHaveLength(2);
  });

  it('REQ-CH-010 events of other detail types and PROCESSING events are ignored', async () => {
    const w = await outboundWorld();
    const deps = { tracking: w.tracking, clock: w.clock, logger: w.logger };
    const base = syntheticMdnEvent({
      mode: 'positive',
      connectorId: CONNECTOR,
      transferId: 't',
      objectKey: OUT_KEY,
      bucket: 'local',
      at: w.clock.now(),
    });
    const detail = base.detail as Record<string, unknown>;
    expect(
      await handleAs2Event({ ...base, 'detail-type': 'AS2 Payload Send Completed' }, deps),
    ).toEqual({
      outcome: 'ignored',
    });
    expect(
      await handleAs2Event({ ...base, detail: { ...detail, 'status-code': 'PROCESSING' } }, deps),
    ).toEqual({
      outcome: 'ignored',
    });
    expect(await events(w.tracking)).toEqual([]);
  });

  it('REQ-CH-010 dispositions follow RFC 4130 vocabulary', () => {
    expect(isPositiveDisposition('automatic-action/MDN-sent-automatically; processed')).toBe(true);
    expect(
      isPositiveDisposition('automatic-action/MDN-sent-automatically; processed/warning: x'),
    ).toBe(true);
    expect(
      isPositiveDisposition(
        'automatic-action/MDN-sent-automatically; processed/error: decryption-failed',
      ),
    ).toBe(false);
    expect(
      isPositiveDisposition('automatic-action/MDN-sent-automatically; failed/failure: unsupported'),
    ).toBe(false);
    expect(isPositiveDisposition(undefined)).toBe(false);
  });
});

describe('as2 event validation (WP-407 AC4)', () => {
  const sample = (objectKey: string) =>
    syntheticMdnEvent({
      mode: 'positive',
      connectorId: CONNECTOR,
      transferId: 'transfer-x',
      objectKey,
      bucket: 'payloads',
      at: new Date('2026-12-21T10:00:00.000Z'),
    });

  it.each([
    ['no detail', { source: 'aws.transfer', 'detail-type': 'AS2 MDN Receive Completed' }],
    ['another source', { ...sample(OUT_KEY), source: 'aws.s3' }],
    [
      'no file key',
      { ...sample(OUT_KEY), detail: { 's3-attributes': {}, 'status-code': 'COMPLETED' } },
    ],
    [
      'an unknown status',
      {
        ...sample(OUT_KEY),
        detail: { ...(sample(OUT_KEY).detail as object), 'status-code': 'DONE' },
      },
    ],
    ['not an object', 'AS2 MDN'],
  ])(
    'REQ-CH-010 an event with %s is rejected with CONFIG_INVALID and writes nothing',
    async (_name, event) => {
      const w = await outboundWorld();
      await expect(
        handleAs2Event(event, { tracking: w.tracking, clock: w.clock, logger: w.logger }),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
      });
      expect(await events(w.tracking)).toEqual([]);
    },
  );

  it.each([
    ['the inbound prefix', `t/${TENANT}/in/2026/12/21/${ARTIFACT}`],
    ['the inbox', `t/${TENANT}/inbox/${CHANNEL_ID}/${ARTIFACT}`],
    ['no tenant layout', `out/2026/12/21/${ARTIFACT}`],
    ['a non-uuid tenant', `t/acme/out/2026/12/21/${ARTIFACT}`],
    ['a non-uuid artifact', `t/${TENANT}/out/2026/12/21/INVOIC_1.edi`],
  ])('REQ-CH-010 an event whose key is in %s is dropped and writes nothing', async (_name, key) => {
    const w = await outboundWorld();
    const logger = captureLogger();
    const result = await handleAs2Event(sample(key), {
      tracking: w.tracking,
      clock: w.clock,
      logger,
    });
    expect(result).toEqual({ outcome: 'dropped', reason: 'key' });
    expect(await events(w.tracking)).toEqual([]);
    expect(logger.lines).toEqual([
      expect.objectContaining({ level: 'warn', message: 'channel.as2.event_dropped' }),
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain(key);
  });

  it('REQ-CH-010 events for an unknown artifact or another bucket are dropped', async () => {
    const w = await outboundWorld();
    const deps = { tracking: w.tracking, clock: w.clock, logger: w.logger };
    const unknown = `t/${TENANT}/out/2026/12/21/0190a8f0-0000-7000-8000-0000000000a9`;
    expect(await handleAs2Event(sample(unknown), deps)).toEqual({
      outcome: 'dropped',
      reason: 'artifact',
    });
    const otherTenant = `t/0190a8f0-0000-7000-8000-000000000002/out/2026/12/21/${ARTIFACT}`;
    expect(await handleAs2Event(sample(otherTenant), deps)).toEqual({
      outcome: 'dropped',
      reason: 'artifact',
    });
    expect(await handleAs2Event(sample(OUT_KEY), { ...deps, bucket: 'other' })).toEqual({
      outcome: 'dropped',
      reason: 'bucket',
    });
    expect(await events(w.tracking)).toEqual([]);
  });

  it('REQ-CH-010 keys with the leading slash of the event form parse to tenant and artifact', () => {
    expect(parseOutboundKey(OUT_KEY)).toEqual({ tenantId: TENANT, artifactId: ARTIFACT });
    expect(parseOutboundKey(`t/${TENANT}/out/${ARTIFACT}`)).toEqual({
      tenantId: TENANT,
      artifactId: ARTIFACT,
    });
  });
});

describe('as2 receipts for a file sent under its own name (WP-409)', () => {
  const OTHER = '0190a8f0-0000-7000-8000-0000000000b9';
  const AS2_DIR = `t/${TENANT}/out/2026/12/21/as2`;
  const copyKey = (filename: string) => `${AS2_DIR}/${ARTIFACT}/${filename}`;
  const receipt = (fileKey: string, mode: Exclude<StubMdnMode, 'none'> = 'positive') => {
    const event = syntheticMdnEvent({
      mode,
      connectorId: CONNECTOR,
      transferId: 'transfer-409',
      objectKey: OUT_KEY,
      bucket: 'payloads',
      at: new Date('2026-12-21T10:00:00.000Z'),
    });
    return {
      ...event,
      detail: {
        ...(event.detail as object),
        's3-attributes': { 'file-bucket': 'payloads', 'file-key': fileKey },
      },
    };
  };
  const recordedFor = async (event: unknown) => {
    const w = await outboundWorld();
    const deps = { tracking: w.tracking, clock: w.clock, logger: w.logger };
    const first = await handleAs2Event(event, deps);
    const second = await handleAs2Event(event, deps);
    const recorded = (await events(w.tracking)).map(({ level, code, message, data }) => ({
      level,
      code,
      message,
      data,
    }));
    return { first, second, recorded, logs: JSON.stringify(w.logger.lines) };
  };

  it.each(['positive', 'negative', 'failed'] as const)(
    'REQ-CH-010 REQ-ACK-005 AC1 AC5 a %s receipt that names the copy is recorded once, as for the original key',
    async (mode) => {
      const copy = await recordedFor(receipt(`/${copyKey('INVOIC_1.edi')}`, mode));
      expect(copy.first).toMatchObject({
        outcome: 'recorded',
        tenantId: TENANT,
        artifactId: ARTIFACT,
        status: mode,
      });
      expect(copy.second).toMatchObject({ outcome: 'duplicate', artifactId: ARTIFACT });
      expect(copy.recorded).toHaveLength(1);
      const original = await recordedFor(receipt(`/${OUT_KEY}`, mode));
      expect(copy.recorded).toEqual(original.recorded);
      expect(copy.logs).toContain('channel.as2.mdn_recorded');
      expect(copy.logs).not.toContain('INVOIC_1');
      expect(copy.logs).not.toContain('/out/');
    },
  );

  it('REQ-CH-010 AC2 a filename that is a UUID does not change which artifact is found', async () => {
    const { first, recorded } = await recordedFor(receipt(copyKey(OTHER)));
    expect(first).toMatchObject({ outcome: 'recorded', artifactId: ARTIFACT });
    expect(recorded).toHaveLength(1);
  });

  it.each(['Invoice 12 March.edi', 'a.b..c.tar.gz', '.edi', 'Rëchnung_Ærø_請求書.edi', 'as2'])(
    'REQ-CH-010 AC3 the filename %s is accepted with and without a leading slash',
    async (filename) => {
      for (const key of [copyKey(filename), `/${copyKey(filename)}`]) {
        const { first } = await recordedFor(receipt(key));
        expect(first).toMatchObject({ outcome: 'recorded', artifactId: ARTIFACT });
      }
    },
  );

  it('REQ-CH-010 AC4 both section 7 key forms parse to the tenant and file artifact', () => {
    const target = { tenantId: TENANT, artifactId: ARTIFACT };
    expect(parseOutboundKey(OUT_KEY)).toEqual(target);
    expect(parseOutboundKey(copyKey('INVOIC_1.edi'))).toEqual(target);
  });

  it.each([
    ['a tenant that is not a UUID', `t/acme/out/2026/12/21/as2/${ARTIFACT}/SECRET.edi`],
    ['an artifact id that is not a UUID', `${AS2_DIR}/INVOIC/SECRET.edi`],
    ['a non-UUID artifact id and a UUID filename', `${AS2_DIR}/SECRET/${ARTIFACT}`],
    ['no filename', `${AS2_DIR}/${ARTIFACT}`],
    ['an empty filename', `${AS2_DIR}/${ARTIFACT}/`],
    ['extra segments', `${AS2_DIR}/${ARTIFACT}/SECRET.edi/more`],
    ['an extra segment that is a UUID', `${AS2_DIR}/${ARTIFACT}/SECRET.edi/${ARTIFACT}`],
  ])('REQ-CH-010 AC4 AC5 an as2/ key with %s is dropped and not logged', async (_name, key) => {
    const { first, recorded, logs } = await recordedFor(receipt(key));
    expect(first).toEqual({ outcome: 'dropped', reason: 'key' });
    expect(recorded).toEqual([]);
    expect(logs).toContain('channel.as2.event_dropped');
    expect(logs).not.toContain('SECRET');
    expect(logs).not.toContain('/out/');
  });
});

describe('as2 inbound (WP-407 AC2)', () => {
  it('REQ-CH-010 a file dropped in the stub inbox is received once through the sink with AS2 metadata', async () => {
    const stubRoot = tempFolder();
    const clock = nearNow();
    const tracking = createMemoryTrackingStore({ clock });
    const blobs = new MemoryBlobStore({ clock });
    const sink = createReferenceSink({ blobs, tracking, clock });
    const seenMeta: Record<string, string>[] = [];
    const watcher = await watchAs2StubInbox({
      stubRoot,
      tenantId: TENANT,
      channel: inChannel({ ...inSettings, postAction: 'delete' }),
      sink: {
        receive(tenantId, channel, file, opts) {
          seenMeta.push(file.meta ?? {});
          expect(channel.type).toBe('as2');
          return sink.receive(tenantId, channel, file, opts);
        },
      },
      clock,
      logger: captureLogger(),
      stableMs: 20,
      rescanMs: 60_000,
    });
    try {
      const inbox = join(stubRoot, 'inbox', CHANNEL_ID);
      await writeFile(join(inbox, 'ORDERS_1.edi'), CONTRACT_BYTES);
      for (let i = 0; i < 100 && sink.received.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await watcher.rescan();
      await new Promise((r) => setTimeout(r, 100));
      expect(sink.received).toHaveLength(1);
      expect(sink.received[0]).toMatchObject({ channelId: CHANNEL_ID, filename: 'ORDERS_1.edi' });
      expect(await readAll(await blobs.get(sink.received[0]?.blobKey ?? ''))).toEqual(
        CONTRACT_BYTES,
      );
      expect(seenMeta).toEqual([{ as2From: PARTNER_PROFILE, as2To: LOCAL_PROFILE }]);
      expect(await fileNames(inbox)).toEqual([]);
    } finally {
      watcher.close();
    }
  });

  it('REQ-CH-010 the watcher refuses a channel that is not inbound as2', async () => {
    const stubRoot = tempFolder();
    const clock = nearNow();
    const deps = {
      stubRoot,
      tenantId: TENANT,
      sink: createReferenceSink({
        blobs: new MemoryBlobStore({ clock }),
        tracking: createMemoryTrackingStore({ clock }),
        clock,
      }),
      clock,
      logger: captureLogger(),
    };
    await expect(watchAs2StubInbox({ ...deps, channel: outChannel() })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it('REQ-CH-010 an AS2 Payload Receive Completed event is received through the inbox path with AS2 metadata', async () => {
    const clock = new TestClock('2026-12-21T10:00:00.000Z');
    const tracking = createMemoryTrackingStore({ clock });
    const blobs = new MemoryBlobStore({ clock });
    const sink = createReferenceSink({ blobs, tracking, clock });
    const server = new MemoryS3Server({ clock });
    server.createBucket('payloads');
    const s3 = server.factory({ region: 'us-east-1', forcePathStyle: false });
    const key = `t/${TENANT}/inbox/${CHANNEL_ID}/ORDERS_2.edi`;
    server.putObject('payloads', key, CONTRACT_BYTES);
    const metas: Record<string, string>[] = [];
    const event = {
      version: '0',
      'detail-type': 'AS2 Payload Receive Completed',
      source: 'aws.transfer',
      detail: {
        's3-attributes': { 'file-bucket': 'payloads', 'file-key': `/${key}` },
        'as2-from': 'BIGBOX',
        'as2-to': 'SPUR',
        'as2-message-id': '<msg-1@bigbox>',
        'agreement-id': AGREEMENT,
        'server-id': SERVER,
        'status-code': 'COMPLETED',
      },
    };
    const result = await receiveAs2Event(event, {
      client: s3,
      sink: {
        receive(tenantId, channel, file, opts) {
          metas.push(file.meta ?? {});
          return sink.receive(tenantId, channel, file, opts);
        },
      },
      channel: inChannel(),
      runId: '0190a8f0-0000-7000-8000-0000000000f2',
    });
    expect(result).toMatchObject({ duplicate: false });
    expect(sink.received).toHaveLength(1);
    expect(metas[0]).toMatchObject({
      key,
      as2From: 'BIGBOX',
      as2To: 'SPUR',
      as2MessageId: '<msg-1@bigbox>',
    });
    const outside = {
      ...event,
      detail: {
        ...event.detail,
        's3-attributes': { 'file-bucket': 'payloads', 'file-key': OUT_KEY },
      },
    };
    await expect(
      receiveAs2Event(outside, { client: s3, sink, channel: inChannel(), runId: 'r' }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(
      await receiveAs2Event(
        { ...event, 'detail-type': 'AS2 MDN Send Completed' },
        { client: s3, sink, channel: inChannel(), runId: 'r' },
      ),
    ).toBeUndefined();
    expect(sink.received).toHaveLength(1);
  });
});

// WP-407 AC7: the local stub passes the shared contract suites. AS2 has no rename and cannot see
// whether the partner already has a file, so those checks are skipped; there are no credentials.
describeOutboundChannel('as2 (local stub)', async () => {
  const clock = new TestClock('2026-12-21T10:00:00.000Z');
  const stubRoot = tempFolder();
  const blobs = new MemoryBlobStore({ clock });
  const transport = new LocalAs2Transport({ stubRoot, blobs, clock, logger: captureLogger() });
  let sends = 0;
  // Stands in for deliver, which stores the outbound bytes under out/ before the send.
  const resolveObjectKey = async (ctx: ChannelCtx, file: OutgoingFile) => {
    const key = `t/${ctx.tenantId}/out/2026/12/21/${(++sends).toString().padStart(4, '0')}/${file.artifactId}`;
    await blobs.put(key, await file.open(), {
      tenantId: ctx.tenantId,
      artifactId: file.artifactId,
      contentType: 'application/octet-stream',
    });
    return key;
  };
  const byName = async (name: string) =>
    (await manifests(stubRoot)).find((m) => m.filename === name);
  return {
    adapter: createAs2OutboundAdapter({ transport, resolveObjectKey }),
    settings: outSettings,
    secrets: {},
    checksExisting: false,
    remote: {
      async put() {},
      async read(name) {
        const m = await byName(name);
        if (m === undefined) return undefined;
        const bytes = await readFile(join(stubRoot, 'outbox', CONNECTOR, m.transferId, name));
        return new Uint8Array(bytes);
      },
      async names() {
        return (await manifests(stubRoot)).map((m) => m.filename);
      },
    },
    clock,
  };
});

describeInboundChannel('as2 (local stub inbox)', async () => {
  const stubRoot = tempFolder();
  const folder = join(stubRoot, 'inbox', CHANNEL_ID);
  await mkdir(folder, { recursive: true });
  const clock = nearNow();
  return {
    adapter: createAs2InboundAdapter({ inbox: createLocalAs2Inbox(stubRoot) }),
    settings: inSettings,
    secrets: {},
    moveTo: 'done',
    remote: {
      put: (name, bytes) => writeFile(join(folder, name), bytes),
      append: (name, bytes) => appendFile(join(folder, name), bytes),
      names: () => fileNames(folder),
      movedNames: () => fileNames(join(folder, 'done')),
    },
    tracking: createMemoryTrackingStore({ clock }),
    blobs: new MemoryBlobStore({ clock }),
    clock,
  };
});
