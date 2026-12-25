import { describe, expect, it } from 'vitest';
import { attachmentName, parseMailMessage } from '../src/mail/mime.ts';
import { OFF } from './helpers.ts';
import {
  INLINE_WITH_FILENAME,
  mailWithAttachments,
  NESTED_MULTIPART,
  NO_ATTACHMENTS,
  QUOTED_PRINTABLE,
  RFC2047_FILENAME,
  RFC2231_FILENAME,
} from './mail-fixtures.ts';

const text = (b: Buffer | undefined) => b?.toString('utf8');

describe('mime.ts over mailparser (WP-406 AC5)', () => {
  const cases: { name: string; raw: Buffer; expected: { filename: string; content: string }[] }[] =
    [
      {
        name: 'nested multipart',
        raw: NESTED_MULTIPART,
        expected: [
          { filename: 'orders.edi', content: "UNA:+.? 'UNB+UNOC:3'" },
          { filename: 'inner.xml', content: '<a/>' },
        ],
      },
      {
        name: 'quoted-printable',
        raw: QUOTED_PRINTABLE,
        expected: [
          { filename: 'qp.txt', content: 'line one with a soft break and an equals = sign' },
        ],
      },
      {
        name: 'RFC 2047 filename',
        raw: RFC2047_FILENAME,
        expected: [{ filename: 'über.edi', content: 'data' }],
      },
      {
        name: 'RFC 2231 filename',
        raw: RFC2231_FILENAME,
        expected: [{ filename: 'über order 1.edi', content: 'data' }],
      },
      { name: 'no attachments', raw: NO_ATTACHMENTS, expected: [] },
    ];

  for (const c of cases) {
    it(`REQ-CON-003 decodes ${c.name}`, async () => {
      const message = await parseMailMessage(c.raw);
      expect(
        message.attachments.map((a) => ({ filename: a.filename, content: text(a.content) })),
      ).toEqual(c.expected);
      expect(message.attachments.map((a) => a.index)).toEqual(c.expected.map((_, i) => i));
    });
  }

  it('REQ-CON-003 decodes base64 byte-exact, with sender and date', async () => {
    const bytes = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
    const message = await parseMailMessage(
      mailWithAttachments([{ filename: 'a.bin', bytes, contentType: 'application/edifact' }]),
    );
    expect(message.from).toBe('orders@partner.example');
    expect(message.date?.toISOString()).toBe('2026-12-21T10:00:00.000Z');
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0]?.contentType).toBe('application/edifact');
    expect(new Uint8Array(message.attachments[0]?.content ?? [])).toEqual(bytes);
  });

  it('REQ-CON-003 an inline part with a filename is an attachment, a nameless inline part is not', async () => {
    const message = await parseMailMessage(INLINE_WITH_FILENAME);
    expect(message.attachments.map((a) => a.filename)).toEqual(['logo.png']);
    expect([...(message.attachments[0]?.content ?? [])]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('REQ-CON-003 a message over the size limit fails with CHANNEL_REJECTED before parsing', async () => {
    const raw = mailWithAttachments([{ filename: 'big.bin', bytes: new Uint8Array(2048) }]);
    await expect(parseMailMessage(raw, 1024)).rejects.toMatchObject({
      code: 'CHANNEL_REJECTED',
      details: { reason: 'too-large' },
    });
  });

  it('REQ-CON-003 attachment names are reduced to a safe last segment', () => {
    expect(attachmentName('../../etc/passwd', 0)).toBe('passwd');
    expect(attachmentName('C:\\dir\\a:b.edi', 0)).toBe('a_b.edi');
    expect(attachmentName(undefined, 2)).toBe('attachment-3');
    expect(attachmentName('..', 0)).toBe('attachment-1');
  });
});

describe('mail channel registration (WP-406)', () => {
  it('REQ-CH-005 registers smtp out and imap, pop3, ses-in in', async () => {
    const { createChannelSettingsRegistry } = await import('@spur/domain');
    const { createChannelRegistry } = await import('../src/registry.ts');
    const { registerMailChannels } = await import('../src/index.ts');
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerMailChannels(registry, OFF);
    expect(registry.types()).toEqual([
      { type: 'imap', directions: ['in'] },
      { type: 'pop3', directions: ['in'] },
      { type: 'ses-in', directions: ['in'] },
      { type: 'smtp', directions: ['out'] },
    ]);
    expect(registry.secretFields('smtp').every((f) => !f.required)).toBe(true);
    expect(registry.secretFields('imap').map((f) => f.name)).toEqual(['username', 'password']);
  });
});
