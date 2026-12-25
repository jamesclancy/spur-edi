import { Readable } from 'node:stream';
import ssh2 from 'ssh2';
import SftpClient from 'ssh2-sftp-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSftpSession, watchConnection } from '../src/sftp/index.ts';
import { ed25519KeyPair } from './ssh-keys.ts';

// Many downloads, uploads and operations over one connection, against an in-process ssh2 server
// on a random port: each registers a listener for the connection's close, and must remove it
// when it finishes. An inbound poll shares one connection over up to 10,000 files, so a listener
// left behind keeps each download's streams alive until the poll ends.

const { Server, utils } = ssh2;
const { STATUS_CODE } = utils.sftp;
const PASSWORD = 'in-process-listener-password';
const hostKey = ed25519KeyPair();
const CONTENT = Buffer.from("UNA:+.? 'UNB+UNOC:3'");

let server: InstanceType<typeof Server>;
let port = 0;
/** Server sides of the open connections, to drop them. */
const serverConnections = new Set<{ end(): void }>();

beforeAll(async () => {
  server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    serverConnections.add(client);
    client.on('close', () => serverConnections.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.password === PASSWORD) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        accept().on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          const names = new Map<number, string>();
          let next = 0;
          sftp.on('OPEN', (id, filename) => {
            const handle = Buffer.alloc(4);
            handle.writeUInt32BE(next);
            names.set(next++, filename);
            sftp.handle(id, handle);
          });
          sftp.on('READ', (id, handle, offset, length) => {
            const name = names.get(handle.readUInt32BE(0)) ?? '';
            // `STALL` never answers: the download is in flight when the connection drops.
            if (name.endsWith('STALL')) return;
            if (offset >= CONTENT.length) return sftp.status(id, STATUS_CODE.EOF);
            sftp.data(id, CONTENT.subarray(offset, offset + length));
          });
          // ssh2's write stream sets the file mode on its handle after opening it.
          sftp.on('FSETSTAT', (id) => sftp.status(id, STATUS_CODE.OK));
          sftp.on('WRITE', (id) => sftp.status(id, STATUS_CODE.OK));
          sftp.on('REMOVE', (id) => sftp.status(id, STATUS_CODE.OK));
          sftp.on('CLOSE', (id) => sftp.status(id, STATUS_CODE.OK));
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function openSession() {
  const client = new SftpClient('listeners', { error: () => {} });
  await client.connect({ host: '127.0.0.1', port, username: 'spur', password: PASSWORD });
  const watch = watchConnection(client.client);
  const session = createSftpSession(client, 2_000, () => client.client.destroy(), watch);
  return { client, watch, session };
}

const readAll = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

describe('sftp session close listeners (REQ-CH-005)', () => {
  it('REQ-CH-005 finished downloads, uploads and operations leave no close listener behind', async () => {
    const { watch, session } = await openSession();
    try {
      for (let i = 0; i < 30; i++) {
        expect(await readAll(session.read(`/in/f${i}.edi`))).toEqual(CONTENT);
      }
      // A download the consumer abandons also removes its listener.
      const abandoned = session.read('/in/abandoned.edi');
      abandoned.destroy();
      await new Promise((resolve) => abandoned.once('close', resolve));
      for (let i = 0; i < 10; i++) {
        await session.write(`/out/f${i}.edi`, Readable.from([CONTENT]));
        await session.delete(`/out/f${i}.edi`);
      }
      expect(watch.listenerCount()).toBe(0);
    } finally {
      await session.end();
    }
  });

  it('REQ-CH-005 a drop still fails a download in flight with CHANNEL_UNREACHABLE', async () => {
    const { watch, session } = await openSession();
    for (let i = 0; i < 5; i++) await readAll(session.read(`/in/f${i}.edi`));
    const stalled = session.read('/in/STALL');
    const failure = readAll(stalled).then(
      () => undefined,
      (e: unknown) => e,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(watch.listenerCount()).toBe(1);
    for (const connection of serverConnections) connection.end();
    expect(await failure).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
    expect(watch.listenerCount()).toBe(0);
    await session.end();
  });
});
