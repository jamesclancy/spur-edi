// Mail messages written for this repo from RFC 5322, 2045, 2046, 2047, 2183 and 2231. No
// message here is copied from another product.

export interface FixtureAttachment {
  filename: string;
  bytes: Uint8Array;
  contentType?: string;
}

const base64Lines = (bytes: Uint8Array): string =>
  (
    Buffer.from(bytes)
      .toString('base64')
      .match(/.{1,76}/g) ?? []
  ).join('\r\n');

/** A message with a text body and each attachment base64-encoded in `multipart/mixed`. */
export function mailWithAttachments(
  attachments: readonly FixtureAttachment[],
  headers: { from?: string; subject?: string; date?: string; messageId?: string } = {},
): Buffer {
  const boundary = 'spur-fixture-boundary';
  const lines = [
    `From: ${headers.from ?? 'Partner <orders@partner.example>'}`,
    'To: inbox@spur.local',
    `Subject: ${headers.subject ?? 'Orders'}`,
    `Date: ${headers.date ?? 'Mon, 21 Dec 2026 10:00:00 +0000'}`,
    `Message-ID: ${headers.messageId ?? '<fixture@partner.example>'}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Body text that is never a file.',
  ];
  for (const a of attachments) {
    lines.push(
      `--${boundary}`,
      `Content-Type: ${a.contentType ?? 'application/octet-stream'}; name="${a.filename}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${a.filename}"`,
      '',
      base64Lines(a.bytes),
    );
  }
  lines.push(`--${boundary}--`, '');
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

const crlf = (lines: readonly string[]): Buffer => Buffer.from(lines.join('\r\n'), 'utf8');

/** Nested multipart: alternative body, an attachment, and a nested mixed part with another. */
export const NESTED_MULTIPART = crlf([
  'From: orders@partner.example',
  'Subject: nested',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="outer"',
  '',
  '--outer',
  'Content-Type: multipart/alternative; boundary="alt"',
  '',
  '--alt',
  'Content-Type: text/plain',
  '',
  'plain body',
  '--alt',
  'Content-Type: text/html',
  '',
  '<p>html body</p>',
  '--alt--',
  '--outer',
  'Content-Type: application/edifact',
  'Content-Transfer-Encoding: base64',
  'Content-Disposition: attachment; filename="orders.edi"',
  '',
  Buffer.from("UNA:+.? 'UNB+UNOC:3'").toString('base64'),
  '--outer',
  'Content-Type: multipart/mixed; boundary="inner"',
  '',
  '--inner',
  'Content-Type: application/xml',
  'Content-Disposition: attachment; filename="inner.xml"',
  '',
  '<a/>',
  '--inner--',
  '--outer--',
  '',
]);

/** A quoted-printable text attachment with soft line breaks and an encoded `=`. */
export const QUOTED_PRINTABLE = crlf([
  'From: orders@partner.example',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b"',
  '',
  '--b',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  'Content-Disposition: attachment; filename="qp.txt"',
  '',
  'line one with a soft=',
  ' break and an equals =3D sign',
  '--b--',
  '',
]);

/** RFC 2047 encoded-word file name (`über.edi`). */
export const RFC2047_FILENAME = crlf([
  'From: orders@partner.example',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b"',
  '',
  '--b',
  'Content-Type: application/octet-stream',
  'Content-Disposition: attachment; filename="=?UTF-8?B?w7xiZXIuZWRp?="',
  '',
  'data',
  '--b--',
  '',
]);

/** RFC 2231 extended and continued file name (`über order 1.edi`). */
export const RFC2231_FILENAME = crlf([
  'From: orders@partner.example',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b"',
  '',
  '--b',
  'Content-Type: application/octet-stream',
  "Content-Disposition: attachment; filename*0*=UTF-8''%C3%BCber%20; filename*1*=order%201.edi",
  '',
  'data',
  '--b--',
  '',
]);

/** An inline image with a file name inside `multipart/related`, and a nameless inline part. */
export const INLINE_WITH_FILENAME = crlf([
  'From: orders@partner.example',
  'MIME-Version: 1.0',
  'Content-Type: multipart/related; boundary="r"',
  '',
  '--r',
  'Content-Type: text/html',
  '',
  '<img src="cid:logo">',
  '--r',
  'Content-Type: image/png',
  'Content-ID: <logo>',
  'Content-Transfer-Encoding: base64',
  'Content-Disposition: inline; filename="logo.png"',
  '',
  Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
  '--r',
  'Content-Type: application/octet-stream',
  'Content-Disposition: inline',
  '',
  'not a file',
  '--r--',
  '',
]);

/** A plain message without attachments. */
export const NO_ATTACHMENTS = crlf([
  'From: Someone <someone@partner.example>',
  'Subject: hello',
  'Content-Type: text/plain',
  '',
  'Just text.',
  '',
]);
