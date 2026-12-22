// Browser uploads for the config screens (REQ-API-005, Q-073): `createUpload` returns a presigned
// URL, the file goes there with a PUT, and later mutations reference the upload key.
import { SpurError } from '@spur/domain';
import { z } from 'zod';

const headersSchema = z.record(z.string(), z.string()).nullish();

export interface UploadDeps {
  file: Blob;
  filename: string;
  createUpload: (filename: string) => Promise<{ uploadKey: string; url: string; headers: unknown }>;
  put: (
    url: string,
    init: { method: 'PUT'; headers: Record<string, string>; body: Blob },
  ) => Promise<Response>;
}

/** Stages one file and returns its upload key. Throws SpurError if the PUT fails. */
export async function stageUpload(deps: UploadDeps): Promise<string> {
  // The API refuses names with a path; keep only the last segment.
  const filename = deps.filename.split(/[/\\]/).pop() || 'upload';
  const upload = await deps.createUpload(filename);
  const headers = headersSchema.parse(upload.headers) ?? {};
  const response = await deps.put(upload.url, { method: 'PUT', headers, body: deps.file });
  if (!response.ok) {
    throw new SpurError('INTERNAL', `Upload failed with HTTP ${response.status}`, {
      details: { status: response.status },
    });
  }
  return upload.uploadKey;
}
