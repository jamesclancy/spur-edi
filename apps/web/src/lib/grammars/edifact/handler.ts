// The directory worker's request handler (WP-917). directory.worker.ts passes each message
// here; the handler keeps the last directory read so a later request can build one message's
// grammar from it (the handle of deliverable 5). Requests are checked with Zod at the boundary.
import { MEMBER_ROLES } from '@spur/edifact-directory';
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
    /** The user's answer to a "choose" result, passed to discovery (WP-920). */
    choices: z
      .strictObject({
        release: z.string().min(1).optional(),
        members: z.partialRecord(z.enum(MEMBER_ROLES), z.string().min(1)).optional(),
      })
      .optional(),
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

export function createDirectoryHandler(): (data: unknown) => Promise<DirectoryResponse> {
  let session: DirectorySession | undefined;
  return async (data) => {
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
      session = undefined;
      const result = await readDirectory(request.files, {
        ...(request.choices === undefined ? {} : { choices: request.choices }),
      });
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
