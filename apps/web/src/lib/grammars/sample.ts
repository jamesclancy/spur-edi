// Parse sample (WP-510, REQ-API-005, Q-073): stage the file through `createUpload(SAMPLE)` and its
// presigned PUT, then reference the upload key in `parseSample`.
import { SpurError } from '@spur/domain';
import { z } from 'zod';

const headersSchema = z.record(z.string(), z.string()).nullish();

export interface SampleUploadDeps<R> {
  grammarId: string;
  file: Blob;
  filename: string;
  createUpload: (filename: string) => Promise<{ uploadKey: string; url: string; headers: unknown }>;
  put: (
    url: string,
    init: { method: 'PUT'; headers: Record<string, string>; body: Blob },
  ) => Promise<Response>;
  parseSample: (grammarId: string, uploadKey: string) => Promise<R>;
}

/** Uploads the sample and parses it against the grammar. Throws SpurError if the PUT fails. */
export async function parseUploadedSample<R>(deps: SampleUploadDeps<R>): Promise<R> {
  // The API refuses names with a path; keep only the last segment.
  const filename = deps.filename.split(/[/\\]/).pop() || 'sample';
  const upload = await deps.createUpload(filename);
  const headers = headersSchema.parse(upload.headers) ?? {};
  const response = await deps.put(upload.url, { method: 'PUT', headers, body: deps.file });
  if (!response.ok) {
    throw new SpurError('INTERNAL', `Sample upload failed with HTTP ${response.status}`, {
      details: { status: response.status },
    });
  }
  return deps.parseSample(deps.grammarId, upload.uploadKey);
}
