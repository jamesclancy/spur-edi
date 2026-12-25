import { type As2TwinOptions, createAs2Driver } from './as2.ts';
import type { TwinDriverFactory, TwinDrivers } from './driver.ts';
import { createFtpDriver } from './ftp.ts';
import { createLocaldirDriver } from './localdir.ts';
import { createMailboxDriver, type MailboxTwinOptions } from './mailbox.ts';
import { createS3Driver, type S3TwinOptions } from './s3.ts';
import { createSftpDriver } from './sftp.ts';
import { createSmtpDriver, type SmtpTwinOptions } from './smtp.ts';

export * from './driver.ts';

/**
 * The twin drivers of the local target that need no configuration (WP-314b). `http-in` and
 * `http-out` (WP-314d), and `smtp`, `imap` and `pop3` (WP-314e) come later; a channel of a type
 * without a driver fails its scenario's setup (Q-287 point 2).
 */
export const defaultTwinDrivers: TwinDrivers = {
  localdir: createLocaldirDriver,
  sftp: () => createSftpDriver(),
  ftp: () => createFtpDriver(),
  ftps: () => createFtpDriver(),
};

export interface LocalTwinOptions {
  /** The local S3 server, for `s3` (WP-314c). */
  s3?: S3TwinOptions;
  /** The AS2 folder stub, for `as2` (WP-314c). */
  as2?: As2TwinOptions;
}

/** The default drivers, with `s3` and `as2` when their twins are configured (WP-314c). */
export function localTwinDrivers(options: LocalTwinOptions): TwinDrivers {
  const { s3, as2 } = options;
  return {
    ...defaultTwinDrivers,
    ...(s3 === undefined ? {} : { s3: () => createS3Driver(s3) }),
    ...(as2 === undefined ? {} : { as2: () => createAs2Driver(as2) }),
  };
}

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
