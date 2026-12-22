import { describe, expect, it } from 'vitest';
import { FIXTURE_IDS, FIXTURE_NOW } from '../src/mocks/fixtures.ts';
import { createStubContext, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { resolveUploadKey, stagingKey, UPLOAD_TTL_SECONDS } from '../src/uploads.ts';
import { run } from './helpers.ts';

const T1 = FIXTURE_IDS.tenant[0];
const T2 = FIXTURE_IDS.tenant[1];
const UPLOAD_ID = '01940000-0000-7000-8000-00000000abcd';
const CREATE = `mutation { createUpload(purpose: SAMPLE, filename: "orders 1.edi") {
  uploadKey url expiresAt headers } }`;

describe('AC11 REQ-API-005 REQ-SEC-001 uploads', () => {
  it('REQ-API-005 createUpload returns a 300-second URL for a staging key of the caller tenant', async () => {
    const result = await run(CREATE);
    expect(result.errors).toBeUndefined();
    const upload = result.data.createUpload;
    expect(upload.uploadKey).toMatch(
      new RegExp(
        `^t/${T1}/uploads/sample/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$`,
      ),
    );
    expect(UPLOAD_TTL_SECONDS).toBe(300);
    expect(Date.parse(upload.expiresAt) - Date.parse(FIXTURE_NOW)).toBe(300_000);
    expect(upload.url).toContain(upload.uploadKey);
  });

  it('Q-073 the filename is metadata only, never in the key', async () => {
    const result = await run(CREATE);
    expect(result.data.createUpload.uploadKey).not.toContain('orders');
  });

  it('REQ-API-005 Q-073 CR-025 createUpload returns the signed metadata headers', async () => {
    const result =
      await run(`mutation { createUpload(purpose: SAMPLE, filename: "Bestellung März.edi") {
      uploadKey headers } }`);
    expect(result.errors).toBeUndefined();
    const { uploadKey, headers } = result.data.createUpload;
    expect(headers).toEqual({
      'content-type': 'application/octet-stream',
      'x-amz-meta-filename': 'Bestellung%20M%C3%A4rz.edi',
    });
    expect(uploadKey).not.toMatch(/Bestellung|M%C3%A4rz|März|\.edi/);
  });

  it('REQ-SEC-001 resolveUploadKey accepts a key of the caller tenant and purpose', () => {
    const ctx = createStubContext();
    const key = stagingKey(T1, 'sample', UPLOAD_ID);
    expect(resolveUploadKey(ctx, key, 'sample')).toBe(key);
  });

  it.each([
    ['another tenant', stagingKey(T2, 'sample', UPLOAD_ID)],
    ['another purpose', stagingKey(T1, 'inbound', UPLOAD_ID)],
    ['a path escape', `t/${T1}/uploads/sample/../../${T2}/uploads/sample/${UPLOAD_ID}`],
    ['a final key', `t/${T1}/in/2026/12/21/${UPLOAD_ID}`],
    ['an empty key', ''],
  ])('REQ-SEC-001 SPEC-Q-138 resolveUploadKey rejects %s with FIELD_INVALID', (_, key) => {
    const ctx = createStubContext();
    let error: unknown;
    try {
      resolveUploadKey(ctx, key, 'sample');
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({
      code: 'FIELD_INVALID',
      message: 'Not an upload key of this tenant and purpose',
    });
  });

  it('REQ-SEC-001 resolveUploadKey needs a tenant', () => {
    const ctx = createStubContext(undefined, undefined, { ...STUB_PRINCIPAL, tenantId: null });
    expect(() => resolveUploadKey(ctx, stagingKey(T1, 'sample', UPLOAD_ID), 'sample')).toThrow();
  });
});
