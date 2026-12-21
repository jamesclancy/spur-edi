import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { inboundSettingsSchema } from '../common-settings.ts';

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
});
export type LocaldirInboundSettings = z.infer<typeof localdirInboundSettingsSchema>;

export const localdirOutboundSettingsSchema = z.strictObject({
  /** Folder outbound files are written to. */
  folder: folderSchema,
});
export type LocaldirOutboundSettings = z.infer<typeof localdirOutboundSettingsSchema>;
