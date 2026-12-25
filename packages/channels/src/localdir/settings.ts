import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { commonOutboundShape, inboundSettingsSchema } from '../common-settings.ts';

// Section 11 row `localdir`: folder watch in, write out. Development only, never deployed.

const folderSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => isAbsolute(p), 'The folder must be an absolute path')
  .refine((p) => !p.includes('\0'), 'The folder has a NUL character');

export const localdirInboundSettingsSchema = inboundSettingsSchema({
  /** Folder watched and listed; `moveTo` is resolved against it. */
  folder: folderSchema,
  /** Folder received files are moved to for `postAction: move`, relative to `folder`. */
  moveTo: z
    .string()
    .min(1)
    .max(1024)
    .refine((p) => !p.includes('\0'), 'moveTo has a NUL character')
    .optional(),
}).superRefine((value, ctx) => {
  // Moving into the watched folder renames the file onto itself, so every poll finds it again.
  if (value.moveTo !== undefined && resolve(value.folder, value.moveTo) === resolve(value.folder)) {
    ctx.addIssue({
      code: 'custom',
      path: ['moveTo'],
      message: 'moveTo must differ from the inbound folder',
    });
  }
});
export type LocaldirInboundSettings = z.infer<typeof localdirInboundSettingsSchema>;

export const localdirOutboundSettingsSchema = z.strictObject({
  ...commonOutboundShape,
  /** Folder outbound files are written to. */
  folder: folderSchema,
});
export type LocaldirOutboundSettings = z.infer<typeof localdirOutboundSettingsSchema>;
