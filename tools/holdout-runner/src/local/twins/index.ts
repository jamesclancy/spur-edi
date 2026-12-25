import type { TwinDriverFactory, TwinDrivers } from './driver.ts';
import { createFtpDriver } from './ftp.ts';
import { createLocaldirDriver } from './localdir.ts';
import { createMailboxDriver, type MailboxTwinOptions } from './mailbox.ts';
import { createSftpDriver } from './sftp.ts';
import { createSmtpDriver, type SmtpTwinOptions } from './smtp.ts';

export * from './driver.ts';

/**
 * The twin drivers of the local target by channel type (WP-314b). `s3` and `as2` (WP-314c),
 * `http-in` and `http-out` (WP-314d), and `smtp`, `imap` and `pop3` (WP-314e) come later; a
 * channel of a type without a driver fails its scenario's setup (Q-287 point 2).
 */
export const defaultTwinDrivers: TwinDrivers = {
  localdir: createLocaldirDriver,
  sftp: () => createSftpDriver(),
  ftp: () => createFtpDriver(),
  ftps: () => createFtpDriver(),
};

/** Where the runner reaches the mail twins (WP-314e). */
export interface MailTwinOptions {
  smtp?: SmtpTwinOptions;
  mailbox?: MailboxTwinOptions;
}

/**
 * The `smtp`, `imap` and `pop3` twin drivers (WP-314e): Mailpit through its HTTP API, GreenMail over
 * IMAP with TLS. The local target adds them with the endpoints of the runner's environment.
 */
export function mailTwinDrivers(options: MailTwinOptions = {}): TwinDrivers {
  const mailbox: TwinDriverFactory = (context) => createMailboxDriver(options.mailbox, context);
  return { smtp: () => createSmtpDriver(options.smtp), imap: mailbox, pop3: mailbox };
}
