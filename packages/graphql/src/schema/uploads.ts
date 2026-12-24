import type { Role } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import {
  checkedUploadKey,
  createStagedUpload,
  NOT_AN_UPLOAD_KEY,
  UPLOAD_PURPOSES,
} from '../uploads.ts';
import { failed, vocabEnum } from './common.ts';
import { RunPayload } from './runs.ts';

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
      // REQ-SEC-001: only a staged inbound upload of the caller's tenant (SPEC-Q-138).
      const key = checkedUploadKey(ctx, uploadKey, 'inbound');
      if (key === null) {
        return failed('run', [
          { field: ['uploadKey'], code: 'FIELD_INVALID', message: NOT_AN_UPLOAD_KEY },
        ]);
      }
      return ctx.sources.actions.submitInbound(channelId, key);
    },
  }),
}));
