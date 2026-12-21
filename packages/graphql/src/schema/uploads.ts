import type { Role } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import { createStagedUpload, UPLOAD_PURPOSES } from '../uploads.ts';
import { failed, mustGet, type UserErrorShape, vocabEnum } from './common.ts';
import { RunPayload, startRun } from './runs.ts';

const UploadPurposeEnum = vocabEnum('UploadPurpose', UPLOAD_PURPOSES);

const PresignedUpload = builder
  .objectRef<{ uploadKey: string; url: string; expiresAt: string; headers: unknown }>(
    'PresignedUpload',
  )
  .implement({
    description: 'A presigned upload URL valid for 5 minutes (REQ-API-005).',
    fields: (t) => ({
      uploadKey: t.exposeString('uploadKey'),
      url: t.exposeString('url'),
      expiresAt: t.expose('expiresAt', { type: 'DateTime' }),
      headers: t.expose('headers', { type: 'JSON' }),
    }),
  });

/** The minimum role that may upload for a purpose (WP-501, section 15). */
export function uploadRole(purpose: string): Role {
  if (purpose === 'inbound') return 'operator';
  if (purpose === 'config_bundle') return 'admin';
  return 'developer';
}

const filenameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\]+$/, 'A file name without a path');

builder.mutationFields((t) => ({
  createUpload: t.field({
    // WP-501: the role of the upload's purpose (INBOUND operator, CONFIG_BUNDLE admin).
    authScopes: (_, { purpose }) => ({ [uploadRole(purpose)]: true }),
    type: PresignedUpload,
    args: {
      purpose: t.arg({ type: UploadPurposeEnum, required: true }),
      filename: t.arg.string({ required: true, validate: { schema: filenameSchema } }),
    },
    // Q-073: a staging key in the caller's tenant; the filename is metadata only.
    resolve: (_, { purpose, filename }, ctx) => createStagedUpload(ctx, purpose, filename),
  }),
  submitInbound: t.field({
    authScopes: { operator: true },
    type: RunPayload,
    args: { channelId: t.arg.id({ required: true }), uploadKey: t.arg.string({ required: true }) },
    resolve: (_, { channelId, uploadKey }, ctx) => {
      const channel = mustGet(ctx.data.channels, channelId, 'Channel');
      const errors: UserErrorShape[] = [];
      if (channel.direction !== 'in') {
        errors.push({
          field: ['channelId'],
          code: 'CONFIG_INVALID',
          message: 'Not an inbound channel',
        });
      }
      if (uploadKey.trim() === '') {
        errors.push({ field: ['uploadKey'], code: 'CONFIG_INVALID', message: 'Must not be empty' });
      }
      if (errors.length > 0) return failed('run', errors);
      return startRun(ctx, 'manual', null, 1);
    },
  }),
}));
