import { SpurError } from '@spur/domain';
import type { IdentityProviderAdmin } from '@spur/ports';
import { z } from 'zod';

type ProviderInput = Parameters<IdentityProviderAdmin['upsert']>[0];

/** Letters, digits and dashes, 3 to 32 long: Spur's generated names fit Cognito's own rule. */
export const identityProviderNameSchema = z.string().regex(/^[A-Za-z0-9-]{3,32}$/);
const httpsUrl = z.url({ protocol: /^https$/ });

const providerSchema = z.discriminatedUnion('type', [
  z.object({
    name: identityProviderNameSchema,
    type: z.literal('saml'),
    details: z.strictObject({ metadataUrl: httpsUrl }),
  }),
  z.object({
    name: identityProviderNameSchema,
    type: z.literal('oidc'),
    details: z.strictObject({
      issuer: httpsUrl,
      clientId: z.string().min(1).max(256),
      clientSecret: z.string().min(1).max(512),
      scopes: z.string().min(1).max(512),
    }),
  }),
]);

/**
 * Checks a provider at the boundary (REQ-CON-003, CR-091 section 1). Error details carry paths
 * only, never a value, so a client secret cannot reach an error or a log line.
 */
export function parseIdentityProvider(input: ProviderInput): ProviderInput {
  const parsed = providerSchema.safeParse(input);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'Invalid identity provider', {
      details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
    });
  }
  return parsed.data;
}

/**
 * The identity service of `local` and `memory` (CR-091 section 1): providers in memory. Local
 * sign-in still goes through the mock-oauth2-server, which stands in for every provider.
 */
export class MemoryIdentityProviderAdmin implements IdentityProviderAdmin {
  readonly #providers = new Map<string, ProviderInput>();
  readonly #enabled = new Set<string>();

  async upsert(provider: ProviderInput): Promise<void> {
    const parsed = parseIdentityProvider(provider);
    this.#providers.set(parsed.name, parsed);
  }

  async remove(name: string): Promise<void> {
    this.#enabled.delete(name);
    this.#providers.delete(name);
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    if (!enabled) {
      this.#enabled.delete(name);
      return;
    }
    if (!this.#providers.has(name)) {
      throw new SpurError('NOT_FOUND', 'Unknown identity provider');
    }
    this.#enabled.add(name);
  }

  /**
   * Test only (WP-810b): replaces the offered list as a CloudFormation update of the console
   * client does, with the template's names (`COGNITO` and platform providers), whatever is held.
   */
  resetClientProviders(names: readonly string[]): void {
    this.#enabled.clear();
    for (const name of names) this.#enabled.add(name);
  }

  /** What the service holds, without client secrets; for tests and the contract suite. */
  snapshot(): {
    providers: Record<string, { type: 'saml' | 'oidc'; details: Record<string, string> }>;
    enabled: string[];
  } {
    const providers = Object.fromEntries(
      [...this.#providers].map(([name, p]) => {
        const { clientSecret: _secret, ...details } = p.details;
        return [name, { type: p.type, details }];
      }),
    );
    return { providers, enabled: [...this.#enabled].sort() };
  }
}
