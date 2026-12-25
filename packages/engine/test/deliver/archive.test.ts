// WP-539: the deliver stage copies the files of an archiving outbound channel (Q-665, Q-667).
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LocalAs2Transport, registerAs2Channel, registerLocaldirChannel } from '@spur/channels';
import type { BlobStore } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { as2ObjectKey, createRunFunctions, withAs2ObjectNames } from '../../src/index.ts';
import { events, jobFor, RUN, readObject, TENANT, type World } from '../framework/support.ts';
import {
  BODY,
  CHANNEL,
  deliverWorld,
  enveloped,
  FILE,
  file,
  OUT_KEY,
  PARTNER,
  pump,
  runMinutes,
  scripted,
  tempFolder,
} from './support.ts';

const NAME = 'po_000000017.x12';
const TEMPLATE = 'po_{controlRef}.x12';
const PREFIX = `t/${TENANT}/archive/${CHANNEL}`;
const ARCHIVED = `${PREFIX}/2026/12/${NAME}`;

/** Records the keys of the objects the world's blob store accepted. */
function recordPuts(blobs: BlobStore): string[] {
  const keys: string[] = [];
  const put = blobs.put.bind(blobs);
  blobs.put = async (key, body, meta) => {
    const ref = await put(key, body, meta);
    keys.push(key);
    return ref;
  };
  return keys;
}

const archived = (keys: string[]) => keys.filter((k) => k.includes('/archive/'));

async function archivingWorld(archive = true, type = 'scripted') {
  const world = await deliverWorld({ type, archive, filenameTemplate: TEMPLATE });
  const puts = recordPuts(world.adapters.blobs);
  return { world, puts };
}

/** A second outbound file on the same channel, with other bytes. */
async function otherFile(world: World, id: string, body: string): Promise<void> {
  const key = `t/${TENANT}/out/2026/12/23/${id}`;
  await world.adapters.blobs.put(key, Buffer.from(body), {
    tenantId: TENANT,
    artifactId: id,
    contentType: 'application/edi-x12',
  });
  await world.adapters.tracking.createArtifact(TENANT, {
    id,
    kind: 'file',
    direction: 'out',
    stage: 'enveloped',
    runId: RUN,
    editype: 'x12',
    messageType: '850',
    controlRef: '000000017',
    toPartnerId: PARTNER,
    channelId: CHANNEL,
    blob: { key },
  });
}

describe('archive on send', () => {
  it('REQ-CH-012 Q-665 AC6 an outbound file on an archiving channel is copied to the archive', async () => {
    const { world, puts } = await archivingWorld();
    const sends = scripted(world, () => {});
    await enveloped(world);
    // The month folder is the file artifact's creation month, not the month of the send.
    world.adapters.clock.advanceSeconds(10 * 24 * 3600);
    await pump(world);

    expect(sends.names).toEqual([NAME]);
    expect(await file(world)).toMatchObject({ stage: 'sent', status: 'ok' });
    expect(archived(puts)).toEqual([ARCHIVED]);
    expect(await readObject(world, ARCHIVED)).toBe(BODY);
  });

  it('REQ-CH-012 Q-665 AC6 with archive off no copy is made', async () => {
    const { world, puts } = await archivingWorld(false);
    scripted(world, () => {});
    await enveloped(world);
    await pump(world);
    expect(await file(world)).toMatchObject({ stage: 'sent', status: 'ok' });
    expect(archived(puts)).toEqual([]);
  });

  it('REQ-CH-012 REQ-BLOB-001 AC7 a retry after a failed send leaves one archive object', async () => {
    const { world, puts } = await archivingWorld();
    const sends = scripted(world, (attempt) => {
      if (attempt === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    });
    await enveloped(world);
    await runMinutes(world, 2);
    expect(sends.names).toEqual([NAME, NAME]);
    expect(await file(world)).toMatchObject({ stage: 'sent', status: 'ok' });
    expect(archived(puts)).toEqual([ARCHIVED]);
  });

  it('REQ-CH-012 REQ-BLOB-001 AC7 a resend of the same bytes under the same name leaves one archive object', async () => {
    const { world, puts } = await archivingWorld();
    const sends = scripted(world, () => {});
    await enveloped(world);
    await pump(world);
    const { problems } = await createRunFunctions(world.deps).resendFiles(
      TENANT,
      [FILE],
      undefined,
      'user-1',
    );
    expect(problems).toEqual([]);
    await pump(world);
    expect(sends.names).toEqual([NAME, NAME]);
    const [link] = (await world.adapters.tracking.listChildren(TENANT, FILE)).items;
    expect(await world.adapters.tracking.getArtifact(TENANT, link?.childId ?? '')).toMatchObject({
      stage: 'sent',
      status: 'ok',
    });
    expect(archived(puts)).toEqual([ARCHIVED]);
  });

  it('REQ-CH-012 Q-269 point 3 AC7 another file of the same name in the same month goes to <filename>.<artifactId>', async () => {
    const { world, puts } = await archivingWorld();
    scripted(world, () => {});
    await enveloped(world);
    await pump(world);
    const second = '01900000-0000-7000-8000-0000000000f2';
    await otherFile(world, second, 'ISA*00*~GS*IN~');
    await world.adapters.queue.send('deliver', [jobFor(second, { stage: 'enveloped' })]);
    await pump(world);
    expect(archived(puts)).toEqual([ARCHIVED, `${ARCHIVED}.${second}`]);
    expect(await readObject(world, `${ARCHIVED}.${second}`)).toBe('ISA*00*~GS*IN~');
    expect(await readObject(world, ARCHIVED)).toBe(BODY);
  });

  it('REQ-ENG-006 Q-667 AC8 a failing archive write fails the attempt before the adapter is called', async () => {
    const { world, puts } = await archivingWorld();
    const sends = scripted(world, () => {});
    await enveloped(world);
    const { blobs } = world.adapters;
    const put = blobs.put;
    blobs.put = async (key, body, meta) => {
      if (key.includes('/archive/')) throw new Error('archive store unavailable');
      return put(key, body, meta);
    };
    await pump(world);
    expect(sends.names).toEqual([]);
    expect((await file(world)).status).toBe('queued');
    expect(await events(world, FILE)).toMatchObject([{ code: 'NOT_SENT' }]);

    blobs.put = put;
    world.adapters.clock.advanceSeconds(60);
    await pump(world);
    expect(sends.names).toEqual([NAME]);
    expect(await file(world)).toMatchObject({ stage: 'sent', status: 'ok' });
    expect(archived(puts)).toEqual([ARCHIVED]);
  });

  it('REQ-CH-012 AC9 a localdir delivery is archived too', async () => {
    const folder = await tempFolder();
    const world = await deliverWorld({
      settings: { folder },
      archive: true,
      filenameTemplate: TEMPLATE,
    });
    const puts = recordPuts(world.adapters.blobs);
    registerLocaldirChannel(world.deps.channels);
    await enveloped(world);
    await pump(world);
    expect(await readdir(folder)).toEqual([NAME]);
    expect(archived(puts)).toEqual([ARCHIVED]);
    expect(await readObject(world, ARCHIVED)).toBe(BODY);
  });

  it('REQ-CH-012 AC9 an as2 delivery is archived and its out/ object copy is unchanged', async () => {
    const connectorId = 'c-0123456789abcdef0';
    const world = await deliverWorld({
      type: 'as2',
      archive: true,
      settings: {
        connectorId,
        localProfileId: 'p-0123456789abcdef0',
        partnerProfileId: 'p-0123456789abcdef1',
      },
      filenameTemplate: TEMPLATE,
    });
    const puts = recordPuts(world.adapters.blobs);
    const { blobs, clock, tracking } = world.adapters;
    const stub = new LocalAs2Transport({
      stubRoot: await tempFolder(),
      blobs,
      clock,
      logger: world.deps.log,
    });
    registerAs2Channel(world.deps.channels, { transport: withAs2ObjectNames(stub), tracking });
    await enveloped(world);
    await pump(world);

    expect(await file(world)).toMatchObject({ stage: 'sent', status: 'ok' });
    const copy = as2ObjectKey(OUT_KEY, NAME);
    expect(puts.filter((k) => !k.includes('/archive/'))).toEqual([OUT_KEY, copy]);
    expect(await readObject(world, copy)).toBe(BODY);
    expect(archived(puts)).toEqual([ARCHIVED]);
    expect(await readObject(world, ARCHIVED)).toBe(BODY);
    const [transfer = ''] = await readdir(stub.outboxOf(connectorId));
    const manifest = await readFile(
      join(stub.outboxOf(connectorId), transfer, 'manifest.json'),
      'utf8',
    );
    expect(JSON.parse(manifest)).toMatchObject({ objectKey: copy, artifactId: FILE });
  });
});
