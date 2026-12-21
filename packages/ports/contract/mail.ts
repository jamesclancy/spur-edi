import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Mailer, MailMessage } from '../src/index.ts';
import { type AdapterCleanup, type AdapterFactory, expectSpurError } from './helpers.ts';

export interface MailerHarness {
  mailer: Mailer;
  /** Messages the adapter accepted, where it can observe them. */
  sent?: () => Promise<MailMessage[]>;
}

const MESSAGE: MailMessage = {
  to: ['ops@example.com'],
  subject: 'ACK_OVERDUE for interchange 000000123',
  text: 'No acknowledgement arrived within the SLA.',
};

/** REQ-ARC-003 shared Mailer suite. */
export function describeMailer(
  name: string,
  makeAdapter: AdapterFactory<MailerHarness>,
  cleanup: AdapterCleanup<MailerHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 Mailer contract: ${name}`, () => {
    let h: MailerHarness;
    beforeEach(async () => {
      h = await makeAdapter();
    });
    afterEach(async () => {
      await cleanup(h);
    });

    it('REQ-ARC-003 sends a valid message', async () => {
      await h.mailer.send(MESSAGE);
      if (h.sent !== undefined) expect(await h.sent()).toEqual([MESSAGE]);
    });

    it('REQ-CON-003 rejects a message without recipients or with an invalid address', async () => {
      await expectSpurError(h.mailer.send({ ...MESSAGE, to: [] }), 'CONFIG_INVALID');
      await expectSpurError(
        h.mailer.send({ ...MESSAGE, to: ['not an address'] }),
        'CONFIG_INVALID',
      );
      await expectSpurError(h.mailer.send({ ...MESSAGE, subject: '' }), 'CONFIG_INVALID');
      if (h.sent !== undefined) expect(await h.sent()).toEqual([]);
    });
  });
}
