// The console's side of the directory worker (WP-917). The worker, with fflate and the shared
// parser in its chunk, starts on the first read. File bytes are transferred to it, not copied,
// and never sent anywhere else. Replies carry the request id.
import type { DiscoveryChoices } from '@spur/edifact-directory';
import type { DirectoryRequest, DirectoryResponse } from './handler';
import type { BuiltMessage, DirectoryRead } from './read';

export interface DirectoryReader {
  /**
   * Reads every picked file together: after a "needs files" result, pass the first pick and the
   * added files; after a "choose" result, pass the same files and the user's choice.
   */
  read(files: readonly File[], choices?: DiscoveryChoices): Promise<DirectoryRead>;
  /** One message's grammar and code lists, from the last directory read. */
  build(messageType: string): Promise<BuiltMessage>;
  dispose(): void;
}

const refused = (message: string): DirectoryRead => ({
  kind: 'refused',
  reason: 'parse-failed',
  message,
});

export function createDirectoryReader(): DirectoryReader {
  let worker: Worker | null = null;
  let next = 0;
  let closed = false;
  const pending = new Map<number, (response: DirectoryResponse) => void>();

  const failAll = (message: string) => {
    for (const [id, settle] of pending) settle({ id, op: 'error', message });
    pending.clear();
  };

  const start = (): Worker => {
    const w = new Worker(new URL('./directory.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (event: MessageEvent<DirectoryResponse>) => {
      pending.get(event.data.id)?.(event.data);
      pending.delete(event.data.id);
    };
    w.onerror = () => {
      failAll('the directory reader could not be loaded');
      w.terminate();
      worker = null;
    };
    return w;
  };

  const send = (
    request: (id: number) => DirectoryRequest,
    transfer: Transferable[] = [],
  ): Promise<DirectoryResponse> => {
    if (closed) return Promise.resolve({ id: 0, op: 'error', message: 'the reader was closed' });
    if (typeof Worker !== 'function') {
      return Promise.resolve({ id: 0, op: 'error', message: 'this browser cannot read the files' });
    }
    worker ??= start();
    next += 1;
    const id = next;
    const reply = new Promise<DirectoryResponse>((resolve) => pending.set(id, resolve));
    worker.postMessage(request(id), transfer);
    return reply;
  };

  return {
    async read(files, choices) {
      const picked = await Promise.all(
        files.map(async (file) => ({
          name: file.name,
          bytes: new Uint8Array(await file.arrayBuffer()),
        })),
      );
      const response = await send(
        (id) => ({ id, op: 'read', files: picked, ...(choices === undefined ? {} : { choices }) }),
        picked.map((file) => file.bytes.buffer),
      );
      return response.op === 'read' ? response.read : refused(errorOf(response));
    },
    async build(messageType) {
      const response = await send((id) => ({ id, op: 'build', messageType }));
      if (response.op === 'build') return response.built;
      throw new Error(errorOf(response));
    },
    dispose() {
      closed = true;
      failAll('the reader was closed');
      worker?.terminate();
      worker = null;
    },
  };
}

const errorOf = (response: DirectoryResponse): string =>
  response.op === 'error' ? response.message : 'the directory reader gave an unexpected reply';
