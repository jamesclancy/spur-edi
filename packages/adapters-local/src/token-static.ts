import { roleSchema, SpurError } from '@spur/domain';
import type { Principal, TokenVerifier } from '@spur/ports';
import { z } from 'zod';

export const principalSchema = z.strictObject({
  kind: z.enum(['user', 'api-key']),
  subject: z.string().min(1),
  tenantId: z.uuid(),
  role: roleSchema,
  scopes: z.array(z.string()),
  email: z.email().optional(),
  name: z.string().optional(),
});

export const staticTokensSchema = z.record(z.string().min(16), principalSchema);

/** Maps fixed bearer tokens to principals, for unit tests (OIDC verification is WP-501). */
export class StaticTokenVerifier implements TokenVerifier {
  readonly #tokens: ReadonlyMap<string, Principal>;

  constructor(tokens: Record<string, Principal>) {
    const parsed = staticTokensSchema.safeParse(tokens);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', 'Invalid static token map', {
        details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    this.#tokens = new Map(Object.entries(parsed.data));
  }

  async verify(bearer: string): Promise<Principal> {
    const principal = this.#tokens.get(bearer);
    if (principal === undefined) {
      // SPEC-Q-022: the catalogue has no authentication code; NOT_FOUND reveals nothing.
      throw new SpurError('NOT_FOUND', 'Unknown bearer token');
    }
    return structuredClone(principal);
  }
}
