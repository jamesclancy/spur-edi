import { SpurError } from '@spur/domain';
import type { Mailer, MailMessage } from '@spur/ports';
import { z } from 'zod';

const address = z.email();
const messageSchema = z.strictObject({
  from: address.optional(),
  to: z.array(address).min(1),
  cc: z.array(address).optional(),
  bcc: z.array(address).optional(),
  replyTo: address.optional(),
  subject: z.string().min(1).max(998),
  text: z.string(),
  html: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  attachments: z
    .array(
      z.strictObject({
        filename: z.string().min(1),
        contentType: z.string().min(1),
        content: z.instanceof(Uint8Array),
      }),
    )
    .optional(),
});

/** Validates a message at the boundary (REQ-CON-003). Error details carry paths, not content. */
export function parseMailMessage(msg: MailMessage): MailMessage {
  const parsed = messageSchema.safeParse(msg);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'Invalid mail message', {
      details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
    });
  }
  return parsed.data;
}

/** Captures messages instead of sending them. */
export class MemoryMailer implements Mailer {
  readonly #sent: MailMessage[] = [];

  async send(msg: MailMessage): Promise<void> {
    this.#sent.push(structuredClone(parseMailMessage(msg)));
  }

  get sent(): MailMessage[] {
    return structuredClone(this.#sent);
  }

  clear(): void {
    this.#sent.length = 0;
  }
}
