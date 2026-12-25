import type { TwinDrivers } from './driver.ts';
import { createFtpDriver } from './ftp.ts';
import { createLocaldirDriver } from './localdir.ts';
import { createSftpDriver } from './sftp.ts';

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
