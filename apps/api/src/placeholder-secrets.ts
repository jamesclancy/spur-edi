import { SpurError } from '@spur/domain';
import type { SecretStore } from '@spur/ports';

/**
 * The value every secret has in a preview: plainly fake, and short and plain enough to fit any
 * envelope password element (UNB S005 0022 and UNG 0058 are an..14; UNOA has upper case letters).
 */
export const PLACEHOLDER_SECRET = 'PLACEHOLDER';

/**
 * The SecretStore of the synchronous translate and the route dry run (WP-838b, P8-F01). Their
 * outputs go back to the caller, and the API never returns a secret (REQ-CH-004), so these runs
 * never see the real store: every reference reads as `PLACEHOLDER_SECRET`, like the placeholder
 * counters and state the answer's `placeholders: true` already announces (Q-291). Writes refuse.
 */
export const placeholderSecrets: SecretStore = {
  async get() {
    return { password: PLACEHOLDER_SECRET };
  },
  async put() {
    throw new SpurError('INTERNAL', 'The placeholder secret store is read-only');
  },
  async delete() {
    throw new SpurError('INTERNAL', 'The placeholder secret store is read-only');
  },
};
