import type { Role } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import { tenantIdOf } from '../context.ts';
import { failed, mustGet, type UserErrorShape, vocabEnum } from './common.ts';
import { presign, RunPayload, startRun } from './runs.ts';

const UploadPurposeEnum = vocabEnum('UploadPurpose', [
  'inbound',
  'sample',
  'mapping_test_input',
  'mapping_test_expected',
  'code_list_csv',
  'config_bundle',
]);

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
    resolve: (_, { purpose, filename }, ctx) => {
      // A stub key only: the storage prefixes are chosen by the real resolver (WP-503).
      const stamp = ctx.clock.now().getTime();
      const uploadKey = `uploads/${tenantIdOf(ctx)}/${purpose}/${stamp}-${filename}`;
      const { url, expiresAt } = presign(ctx, uploadKey);
      return { uploadKey, url, expiresAt, headers: { 'content-type': 'application/octet-stream' } };
    },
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
