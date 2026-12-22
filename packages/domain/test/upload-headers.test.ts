import { describe, expect, it } from 'vitest';
import { presignPutHeaders, UPLOAD_FILENAME_HEADER } from '../src/index.ts';

const OCTET = 'application/octet-stream';

describe('REQ-API-005 CR-025 presignPutHeaders', () => {
  it('REQ-API-005 CR-025 Q-200 an ASCII filename is percent-encoded with the content type', () => {
    expect(presignPutHeaders({ filename: 'orders 1.edi', contentType: OCTET })).toEqual({
      'content-type': OCTET,
      'x-amz-meta-filename': 'orders%201.edi',
    });
    expect(UPLOAD_FILENAME_HEADER).toBe('x-amz-meta-filename');
  });

  it('REQ-API-005 CR-025 Q-200 a plain filename round-trips through encode and decode', () => {
    const value = presignPutHeaders({ filename: 'orders.edi' })['x-amz-meta-filename'];
    expect(value).toBe('orders.edi');
    expect(decodeURIComponent(value ?? '')).toBe('orders.edi');
    const unreserved = 'AZaz09-._~.edi';
    expect(presignPutHeaders({ filename: unreserved })['x-amz-meta-filename']).toBe(unreserved);
  });

  it('REQ-API-005 CR-025 a non-ASCII filename is percent-encoded as UTF-8 per RFC 3986', () => {
    const headers = presignPutHeaders({ filename: 'Bestellung März.edi', contentType: OCTET });
    expect(headers['x-amz-meta-filename']).toBe('Bestellung%20M%C3%A4rz.edi');
    expect(decodeURIComponent(headers['x-amz-meta-filename'] ?? '')).toBe('Bestellung März.edi');
    expect(presignPutHeaders({ filename: "日本(1)!'*.edi" })['x-amz-meta-filename']).toBe(
      '%E6%97%A5%E6%9C%AC%281%29%21%27%2A.edi',
    );
  });

  it('REQ-API-005 CR-025 control characters are percent-encoded', () => {
    expect(presignPutHeaders({ filename: 'a\r\nb.edi' })['x-amz-meta-filename']).toBe(
      'a%0D%0Ab.edi',
    );
  });

  it('REQ-API-005 CR-025 Q-200 a filename with % or edge spaces is percent-encoded', () => {
    expect(presignPutHeaders({ filename: '100%.edi' })['x-amz-meta-filename']).toBe('100%25.edi');
    expect(presignPutHeaders({ filename: '100%25.edi' })['x-amz-meta-filename']).toBe(
      '100%2525.edi',
    );
    expect(presignPutHeaders({ filename: ' a.edi ' })['x-amz-meta-filename']).toBe('%20a.edi%20');
    expect(decodeURIComponent('%20a.edi%20')).toBe(' a.edi ');
  });

  it('REQ-API-005 CR-025 Q-200 printable ASCII reserved characters are percent-encoded', () => {
    expect(presignPutHeaders({ filename: 'a+b&c=d;e,f.edi' })['x-amz-meta-filename']).toBe(
      'a%2Bb%26c%3Dd%3Be%2Cf.edi',
    );
  });

  it('REQ-API-005 CR-025 an empty or missing filename adds no filename header', () => {
    expect(presignPutHeaders({ filename: '', contentType: OCTET })).toEqual({
      'content-type': OCTET,
    });
    expect(presignPutHeaders({ contentType: OCTET })).toEqual({ 'content-type': OCTET });
    expect(presignPutHeaders()).toEqual({});
  });
});
