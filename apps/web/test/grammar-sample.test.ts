import { describe, expect, it, vi } from 'vitest';
import { parseUploadedSample } from '../src/lib/grammars/sample';

describe('parse sample upload (WP-510 AC5)', () => {
  it('REQ-API-005 uploads to the presigned URL, then calls parseSample with the returned key', async () => {
    const calls: string[] = [];
    const createUpload = vi.fn(async () => {
      calls.push('createUpload');
      return {
        uploadKey: 't/acme/uploads/sample/u1',
        url: 'https://s3.test/put?sig=1',
        headers: { 'content-type': 'application/octet-stream' },
      };
    });
    const put = vi.fn(async () => {
      calls.push('put');
      return new Response(null, { status: 200 });
    });
    const parseSample = vi.fn(async () => {
      calls.push('parseSample');
      return { ok: true, documents: 2, tree: null, issues: [] };
    });
    const file = new Blob(['UNH+1'], { type: 'text/plain' });
    const result = await parseUploadedSample({
      grammarId: 'g1',
      file,
      filename: 'orders.edi',
      createUpload,
      put,
      parseSample,
    });
    expect(calls).toEqual(['createUpload', 'put', 'parseSample']);
    expect(createUpload).toHaveBeenCalledWith('orders.edi');
    expect(put).toHaveBeenCalledWith('https://s3.test/put?sig=1', {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    });
    expect(parseSample).toHaveBeenCalledWith('g1', 't/acme/uploads/sample/u1');
    expect(result.documents).toBe(2);
  });

  it('REQ-API-005 a failed upload stops before parseSample', async () => {
    const parseSample = vi.fn();
    await expect(
      parseUploadedSample({
        grammarId: 'g1',
        file: new Blob(['x']),
        filename: 'a/b.edi',
        createUpload: async () => ({ uploadKey: 'k', url: 'https://s3.test/', headers: null }),
        put: async () => new Response(null, { status: 403 }),
        parseSample,
      }),
    ).rejects.toThrow(/403/);
    expect(parseSample).not.toHaveBeenCalled();
  });
});
