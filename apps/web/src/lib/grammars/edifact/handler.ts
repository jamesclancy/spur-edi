// The directory worker's request handler (WP-917). directory.worker.ts passes each message
// here; the handler keeps the last directory read so a later request can build one message's
// grammar from it (the handle of deliverable 4). Requests are checked with Zod at the boundary.
import { z } from 'zod';
import {
  type BuiltMessage,
  type DirectoryRead,
  type DirectorySession,
  readDirectory,
} from './read';

const Request = z.discriminatedUnion('op', [
  z.object({
    id: z.number().int(),
    op: z.literal('read'),
    files: z.array(z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) })).min(1),
  }),
  z.object({ id: z.number().int(), op: z.literal('build'), messageType: z.string().min(1) }),
  z.object({ id: z.number().int(), op: z.literal('clear') }),
]);
export type DirectoryRequest = z.input<typeof Request>;

export type DirectoryResponse =
  | { id: number; op: 'read'; read: DirectoryRead }
  | { id: number; op: 'build'; built: BuiltMessage }
  | { id: number; op: 'error'; message: string }
  | { id: number; op: 'clear' };

export function createDirectoryHandler(): (data: unknown) => DirectoryResponse {
  let session: DirectorySession | undefined;
  return (data) => {
    const parsed = Request.safeParse(data);
    if (!parsed.success) {
      return { id: -1, op: 'error', message: 'the directory reader received an invalid request' };
    }
    const request = parsed.data;
    if (request.op === 'clear') {
      session = undefined;
      return { id: request.id, op: 'clear' };
    }
    if (request.op === 'read') {
      const result = readDirectory(request.files);
      session = result.session;
      return { id: request.id, op: 'read', read: result.read };
    }
    if (session === undefined) {
      return { id: request.id, op: 'error', message: 'no directory has been read yet' };
    }
    try {
      return { id: request.id, op: 'build', built: session.build(request.messageType) };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'the grammar could not be built';
      return { id: request.id, op: 'error', message };
    }
  };
}
