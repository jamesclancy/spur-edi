// WP-917 AC4: the directory is read in a worker and nothing goes over the network. The handler is
// what directory.worker.ts runs; the client is the console's side of the worker. AC6: a check
// against a real UNECE download runs only when one is named locally, and skips otherwise.
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDirectoryReader } from '../src/lib/grammars/edifact/client';
import {
  createDirectoryHandler,
  type DirectoryResponse,
} from '../src/lib/grammars/edifact/handler';
import { readDirectory } from '../src/lib/grammars/edifact/read';
import { archiveOf, file, fixtureMembers, nested, release99Z, zip } from './edifact-zip-helpers';

const d96a = () => zip(nested(fixtureMembers('D96A'), archiveOf));
const d99z = () => zip(nested(release99Z(), archiveOf));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('WP-917 AC4 nothing goes over the network', () => {
  it('WP-917 AC4 REQ-WEB-011 a read and a build call neither fetch nor XMLHttpRequest', async () => {
    const fetchSpy = vi.fn();
    const xhrSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('XMLHttpRequest', xhrSpy);
    const handle = createDirectoryHandler();
    const read = await handle({ id: 1, op: 'read', files: [file('d96a.zip', d96a())] });
    expect(read).toMatchObject({ id: 1, op: 'read', read: { kind: 'ok' } });
    const built = await handle({ id: 2, op: 'build', messageType: 'ZZMINI_D96A' });
    expect(built).toMatchObject({ id: 2, op: 'build', built: { messageType: 'ZZMINI_D96A' } });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  });
});

describe('WP-917 the worker request handler', () => {
  it('WP-917 invalid requests, a build before any read, and an unknown message are errors', async () => {
    const handle = createDirectoryHandler();
    expect(await handle({ op: 'read' })).toMatchObject({ id: -1, op: 'error' });
    expect(await handle({ id: 1, op: 'build', messageType: 'ZZMINI_D96A' })).toEqual({
      id: 1,
      op: 'error',
      message: 'no directory has been read yet',
    });
    await handle({ id: 2, op: 'read', files: [file('d96a.zip', d96a())] });
    expect(await handle({ id: 3, op: 'build', messageType: 'NOPE_D96A' })).toMatchObject({
      op: 'error',
    });
    expect(await handle({ id: 4, op: 'clear' })).toEqual({ id: 4, op: 'clear' });
    expect(await handle({ id: 5, op: 'build', messageType: 'ZZMINI_D96A' })).toMatchObject({
      op: 'error',
    });
  });

  it('WP-917 a refused read drops the earlier directory', async () => {
    const handle = createDirectoryHandler();
    await handle({ id: 1, op: 'read', files: [file('d96a.zip', d96a())] });
    const refused = await handle({ id: 2, op: 'read', files: [file('x.zip', new Uint8Array(10))] });
    expect(refused).toMatchObject({ read: { kind: 'refused', reason: 'not-a-zip' } });
    expect(await handle({ id: 3, op: 'build', messageType: 'ZZMINI_D96A' })).toMatchObject({
      op: 'error',
    });
  });

  it("WP-917 AC1b the read request passes the caller's choice to discovery", async () => {
    const handle = createDirectoryHandler();
    const files = [file('a.zip', d96a()), file('b.zip', d99z())];
    expect(await handle({ id: 1, op: 'read', files })).toMatchObject({
      read: { kind: 'choose', choice: 'release' },
    });
    expect(await handle({ id: 2, op: 'read', files, choices: { release: 'D99Z' } })).toMatchObject({
      read: { kind: 'ok', release: 'D99Z' },
    });
    expect(
      await handle({ id: 3, op: 'read', files, choices: { members: { nope: 'x' } } }),
    ).toMatchObject({ id: -1, op: 'error' });
  });
});

/** A Worker stand-in that runs the request handler, as directory.worker.ts does. */
class FakeWorker {
  static made: FakeWorker[] = [];
  static fail = false;
  onmessage: ((event: MessageEvent<DirectoryResponse>) => void) | null = null;
  onerror: (() => void) | null = null;
  transfers: Transferable[][] = [];
  terminated = false;
  private readonly handle = createDirectoryHandler();

  constructor(readonly url: string) {
    FakeWorker.made.push(this);
  }

  postMessage(data: unknown, transfer: Transferable[] = []) {
    this.transfers.push(transfer);
    queueMicrotask(() => {
      if (FakeWorker.fail) this.onerror?.();
      else
        void this.handle(data).then((response) =>
          this.onmessage?.({ data: response } as MessageEvent<DirectoryResponse>),
        );
    });
  }

  terminate() {
    this.terminated = true;
  }
}

const picked = (name: string, bytes: Uint8Array) => new File([bytes.slice()], name);

describe('WP-917 AC4 parsing runs in the worker', () => {
  afterEach(() => {
    FakeWorker.made = [];
    FakeWorker.fail = false;
  });

  it('WP-917 AC4 the worker starts on the first read and gets the file bytes transferred', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const reader = createDirectoryReader();
    expect(FakeWorker.made).toHaveLength(0);
    const read = await reader.read([picked('d96a.zip', d96a())]);
    expect(read).toMatchObject({ kind: 'ok', release: 'D96A' });
    expect(FakeWorker.made).toHaveLength(1);
    expect(String(FakeWorker.made[0]?.url)).toContain('directory.worker');
    expect(FakeWorker.made[0]?.transfers[0]).toHaveLength(1);
    // A second pick reads again over every file, with the caller's choice.
    const again = await reader.read([picked('a.zip', d96a()), picked('b.zip', d99z())], {
      release: 'D96A',
    });
    expect(again).toMatchObject({ kind: 'ok', release: 'D96A' });
    expect(FakeWorker.made).toHaveLength(1);
    const built = await reader.build('ZZMINI_D96A');
    expect(built.messageType).toBe('ZZMINI_D96A');
    await expect(reader.build('NOPE_D96A')).rejects.toThrow(/NOPE_D96A/);
    reader.dispose();
    expect(FakeWorker.made[0]?.terminated).toBe(true);
    expect(await reader.read([picked('d96a.zip', d96a())])).toMatchObject({
      kind: 'refused',
      message: 'the reader was closed',
    });
  });

  it('WP-917 AC4 a worker that fails to load answers the read with a refusal', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    FakeWorker.fail = true;
    const reader = createDirectoryReader();
    expect(await reader.read([picked('d96a.zip', d96a())])).toMatchObject({
      kind: 'refused',
      message: 'the directory reader could not be loaded',
    });
    expect(FakeWorker.made[0]?.terminated).toBe(true);
  });

  it('WP-917 AC4 without Worker support nothing is parsed on the main thread', async () => {
    vi.stubGlobal('Worker', undefined);
    const reader = createDirectoryReader();
    expect(await reader.read([picked('d96a.zip', d96a())])).toMatchObject({
      kind: 'refused',
      message: 'this browser cannot read the files',
    });
  });

  it('WP-917 AC4 the client imports neither fflate nor the parser, so neither runs on the main thread', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/lib/grammars/edifact/client.ts'),
      'utf8',
    );
    const imports = [...source.matchAll(/^import (type )?.*from '([^']+)';$/gm)];
    expect(imports.length).toBeGreaterThan(0);
    for (const [, type] of imports) expect(type).toBe('type ');
    const worker = readFileSync(
      resolve(process.cwd(), 'src/lib/grammars/edifact/directory.worker.ts'),
      'utf8',
    );
    // Q-481: Zod is made jitless before the request schema is built.
    expect(worker.match(/^import .*$/m)?.[0]).toBe("import '../../mappings/worker-jitless';");
  });
});

// AC6, Q-1095: set SPUR_EDIFACT_DOWNLOAD to local download paths, separated by commas (for D.01B,
// the D.01B zip and the D.96A zip). Nothing from them is printed or committed.
const download = process.env.SPUR_EDIFACT_DOWNLOAD;

describe('WP-917 AC6 a real download, only when one is named locally', () => {
  it.skipIf(download === undefined || download === '')(
    'WP-917 AC6 Q-1095 the local download lists its message types',
    async () => {
      const files = (download as string)
        .split(',')
        .map((path) => file(basename(path), new Uint8Array(readFileSync(path))));
      const { read } = await readDirectory(files);
      expect(read.kind).toBe('ok');
      if (read.kind === 'ok') expect(read.messages.length).toBeGreaterThan(0);
    },
  );
});
