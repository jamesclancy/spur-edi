// The `pre-token-generation` function's entry (CR-041, WP-711): the user pool's trigger, which
// states MFA in the access token. Any failure adds no claim (fail closed); see pre-token-mfa.ts.
import type { Logger } from '@spur/adapters-local';
import { cognitoMfaLookup, createPreTokenMfaHandler } from './pre-token-mfa.ts';

const log =
  (level: string) =>
  (message: string, data?: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify({ level, message, ...data })}\n`);
  };
const logger: Logger = { info: log('info'), warn: log('warn'), error: log('error') };

/** `SPUR_AWS_REGION`, or the region Lambda sets for every function. */
const region = process.env.SPUR_AWS_REGION ?? process.env.AWS_REGION ?? '';

export const handler = createPreTokenMfaHandler({ lookup: cognitoMfaLookup({ region }), logger });
