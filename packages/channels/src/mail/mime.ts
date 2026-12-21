import { SpurError } from '@spur/domain';
import { type AddressObject, type Attachment, simpleParser } from 'mailparser';

// Q-050 (answered): mail messages are decoded with `mailparser`; there is no in-house MIME
// decoder. This wrapper only picks the attachments out of the parsed message.

/** Default largest raw message: the 50 MB file cap (section 11). */
export const MAX_MAIL_MESSAGE_BYTES = 50 * 1024 * 1024;

/** One attachment of a mail message, in message order. */
export interface MailAttachment {
  /** Position among the message's attachments, from 0. */
  index: number;
  filename: string;
  contentType: string;
  content: Buffer;
}

export interface MailMessage {
  /** Lower-case address of the first `From` mailbox, when there is one. */
  from?: string;
  /** The `Date` header, when present and valid. */
  date?: Date;
  attachments: MailAttachment[];
}

/** The CHANNEL_REJECTED error for one message; it never carries content. */
export const mailMessageRejected = (
  reason: 'too-large' | 'unparseable' | 'too-many-attachments',
): SpurError =>
  new SpurError('CHANNEL_REJECTED', 'The mail message could not be read', {
    details: { reason },
  });

/** Characters that may not appear in a received file name. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes.
const UNSAFE_NAME = /[/\\:*?"<>|\u0000-\u001f\u007f]/g;

/** A safe file name for an attachment: the last path segment, without unsafe characters. */
export function attachmentName(filename: string | undefined, index: number): string {
  const last = (filename ?? '').split(/[/\\]/).pop() ?? '';
  const cleaned = last.replace(UNSAFE_NAME, '_').trim().slice(0, 255);
  return cleaned === '' || cleaned === '.' || cleaned === '..'
    ? `attachment-${index + 1}`
    : cleaned;
}

/** A part is an attachment when its disposition says so or it carries a file name. */
const isAttachment = (part: Attachment): boolean =>
  part.contentDisposition === 'attachment' || (part.filename ?? '') !== '';

function firstAddress(from: AddressObject | AddressObject[] | undefined): string | undefined {
  const first = Array.isArray(from) ? from[0] : from;
  const address = first?.value.find((mailbox) => mailbox.address !== undefined)?.address;
  return address === undefined || address === '' ? undefined : address.toLowerCase();
}

/**
 * Decodes a raw RFC 5322 message into its attachments (REQ-CON-003). A message over
 * `maxBytes` is refused before parsing; it and a message the parser cannot read fail with
 * CHANNEL_REJECTED. Errors never carry message content.
 */
export async function parseMailMessage(
  raw: Buffer,
  maxBytes: number = MAX_MAIL_MESSAGE_BYTES,
): Promise<MailMessage> {
  if (raw.length > maxBytes) throw mailMessageRejected('too-large');
  let parsed: Awaited<ReturnType<typeof simpleParser>>;
  try {
    parsed = await simpleParser(raw, {
      skipHtmlToText: true,
      skipTextToHtml: true,
      skipImageLinks: true,
      skipTextLinks: true,
    });
  } catch {
    throw mailMessageRejected('unparseable');
  }
  const attachments = parsed.attachments.filter(isAttachment).map((part, index) => ({
    index,
    filename: attachmentName(part.filename, index),
    contentType: part.contentType || 'application/octet-stream',
    content: part.content,
  }));
  const from = firstAddress(parsed.from);
  const date = parsed.date !== undefined && !Number.isNaN(parsed.date.getTime());
  return {
    ...(from === undefined ? {} : { from }),
    ...(date ? { date: parsed.date as Date } : {}),
    attachments,
  };
}
