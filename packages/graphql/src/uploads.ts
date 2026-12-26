import { newId, type PresignPutMetaLike, presignPutHeaders, SpurError } from '@spur/domain';
import type { SpurContext } from './builder.ts';
import { tenantIdOf } from './context.ts';

/** REQ-API-005: presigned URLs are valid for 5 minutes. */
export const UPLOAD_TTL_SECONDS = 300;

/** `UploadPurpose` values in the WP-004 lower-case vocabulary. */
export const UPLOAD_PURPOSES = [
  'inbound',
  'sample',
  'mapping_test_input',
  'mapping_test_expected',
  'code_list_csv',
  'config_bundle',
] as const;
export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Q-073 staging key: `t/<tenantId>/uploads/<purpose>/<uploadId>`; never holds the filename. */
export function stagingKey(tenantId: string, purpose: UploadPurpose, uploadId: string): string {
  return `t/${tenantId}/uploads/${purpose}/${uploadId}`;
}

export interface StagedUpload {
  uploadKey: string;
  url: string;
  expiresAt: string;
  headers: Record<string, string>;
}

/** Content type every staged upload is signed with and the client sends. */
export const UPLOAD_CONTENT_TYPE = 'application/octet-stream';

/**
 * Mints a presigned PUT for a new staging key in the caller's tenant (REQ-API-005, Q-073). The
 * filename goes to the BlobStore as metadata (CR-025), and `headers` are exactly the headers the
 * URL is signed with, which the client must send.
 */
export async function createStagedUpload(
  ctx: Pick<SpurContext, 'principal' | 'clock' | 'sources'>,
  purpose: UploadPurpose,
  filename: string,
): Promise<StagedUpload> {
  const uploadKey = stagingKey(tenantIdOf(ctx), purpose, newId(ctx.clock));
  const expiresAt = new Date(ctx.clock.now().getTime() + UPLOAD_TTL_SECONDS * 1000);
  const meta: PresignPutMetaLike = { filename, contentType: UPLOAD_CONTENT_TYPE };
  const url = await ctx.sources.uploads.presignPut(uploadKey, UPLOAD_TTL_SECONDS, meta);
  return {
    uploadKey,
    url,
    expiresAt: expiresAt.toISOString(),
    headers: ctx.sources.uploads.headers?.(uploadKey, meta) ?? presignPutHeaders(meta),
  };
}

/**
 * The staging key a mutation was given, checked against the caller's tenant and the expected
 * purpose (REQ-SEC-001). Every mutation that takes an `uploadKey` calls this first.
 *
 * SPEC-Q-138: a key of another tenant, of another purpose, or of the wrong shape all throw the
 * same FIELD_INVALID error, so the response never tells which check failed.
 */
export function resolveUploadKey(
  ctx: Pick<SpurContext, 'principal'>,
  key: string,
  purpose: UploadPurpose,
): string {
  const prefix = `t/${tenantIdOf(ctx)}/uploads/${purpose}/`;
  const uploadId = key.startsWith(prefix) ? key.slice(prefix.length) : '';
  if (!UUID.test(uploadId)) {
    throw new SpurError('FIELD_INVALID', 'Not an upload key of this tenant and purpose', {
      details: { field: 'uploadKey' },
    });
  }
  return key;
}

/** The message every refused upload key gets (SPEC-Q-138). */
export const NOT_AN_UPLOAD_KEY = 'Not an upload key of this tenant and purpose';

/** `resolveUploadKey`, with null in place of its FIELD_INVALID error. */
export function checkedUploadKey(
  ctx: Pick<SpurContext, 'principal'>,
  key: string,
  purpose: UploadPurpose,
): string | null {
  try {
    return resolveUploadKey(ctx, key, purpose);
  } catch (error) {
    if (error instanceof SpurError && error.code === 'FIELD_INVALID') return null;
    throw error;
  }
}
