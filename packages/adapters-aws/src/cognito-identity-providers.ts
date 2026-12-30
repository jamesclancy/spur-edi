import {
  CognitoIdentityProviderClient,
  CreateIdentityProviderCommand,
  DeleteIdentityProviderCommand,
  DescribeIdentityProviderCommand,
  DescribeUserPoolClientCommand,
  UpdateIdentityProviderCommand,
  UpdateUserPoolClientCommand,
  type UpdateUserPoolClientCommandInput,
} from '@aws-sdk/client-cognito-identity-provider';
import { type Logger, parseIdentityProvider, silentLogger } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import type { IdentityProviderAdmin } from '@spur/ports';
import { awsErrorInfo, classifyAwsError } from './aws-errors.ts';

/** The one method of the SDK client the adapter calls, so tests can pass a fake. */
export interface CognitoClientLike {
  send(command: object): Promise<unknown>;
}

export interface CognitoIdentityProviderAdminOptions {
  /** The deployment's shared user pool (WP-603b). */
  userPoolId: string;
  /** The console's app client, whose supported providers `setEnabled` changes. */
  clientId: string;
  client: CognitoClientLike;
  /** Operation and error names only: never provider details, which hold the client secret. */
  logger?: Logger;
}

/**
 * The fields `UpdateUserPoolClient` takes. Cognito resets every field a request leaves out, so
 * an update copies them all from `DescribeUserPoolClient` and changes only the providers.
 */
const CLIENT_FIELDS = [
  'ClientName',
  'RefreshTokenValidity',
  'AccessTokenValidity',
  'IdTokenValidity',
  'TokenValidityUnits',
  'ReadAttributes',
  'WriteAttributes',
  'ExplicitAuthFlows',
  'SupportedIdentityProviders',
  'CallbackURLs',
  'LogoutURLs',
  'DefaultRedirectURI',
  'AllowedOAuthFlows',
  'AllowedOAuthScopes',
  'AllowedOAuthFlowsUserPoolClient',
  'AnalyticsConfiguration',
  'PreventUserExistenceErrors',
  'EnableTokenRevocation',
  'EnablePropagateAdditionalUserContextData',
  'AuthSessionValidity',
  'RefreshTokenRotation',
] as const satisfies readonly (keyof UpdateUserPoolClientCommandInput)[];

/** SAML's usual email claim; `email_verified` must come from the provider too (CR-039). */
const SAML_EMAIL = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress';

const isNotFound = (error: unknown) => awsErrorInfo(error).name === 'ResourceNotFoundException';

/**
 * `IdentityProviderAdmin` on Cognito (WP-809, CR-091): tenant providers on the shared pool, offered
 * through the console's app client. Cognito, not Spur, fetches the SAML metadata or OIDC
 * discovery document, so Spur makes no request to a tenant-supplied URL. A provider Cognito
 * refuses (a bad issuer or metadata) is CONFIG_INVALID; the secret is never logged.
 */
export class CognitoIdentityProviderAdmin implements IdentityProviderAdmin {
  readonly #o: CognitoIdentityProviderAdminOptions;
  readonly #logger: Logger;

  constructor(options: CognitoIdentityProviderAdminOptions) {
    this.#o = options;
    this.#logger = options.logger ?? silentLogger;
  }

  async #send<T>(operation: string, command: object): Promise<T> {
    try {
      return (await this.#o.client.send(command)) as T;
    } catch (error) {
      const failure = classifyAwsError('Cognito', operation, error);
      this.#logger.warn('cognito identity provider call failed', {
        operation,
        errorName: awsErrorInfo(error).name,
      });
      throw failure;
    }
  }

  async upsert(provider: Parameters<IdentityProviderAdmin['upsert']>[0]): Promise<void> {
    const { name, type, details } = parseIdentityProvider(provider);
    const fields = {
      UserPoolId: this.#o.userPoolId,
      ProviderName: name,
      ProviderType: type === 'saml' ? ('SAML' as const) : ('OIDC' as const),
      ProviderDetails: (type === 'saml'
        ? { MetadataURL: details.metadataUrl ?? '' }
        : {
            oidc_issuer: details.issuer ?? '',
            client_id: details.clientId ?? '',
            client_secret: details.clientSecret ?? '',
            authorize_scopes: details.scopes ?? '',
            attributes_request_method: 'GET',
          }) as Record<string, string>,
      // CR-039 option D: email and email_verified only, each from the provider's own claim.
      // SPEC-Q-1067: the SAML claim names a tenant's provider must send.
      AttributeMapping: {
        email: type === 'saml' ? SAML_EMAIL : 'email',
        email_verified: 'email_verified',
      } as Record<string, string>,
    };
    const current = await this.#describe(name);
    if (current === type.toUpperCase()) {
      const { ProviderType: _type, ...update } = fields;
      await this.#send('UpdateIdentityProvider', new UpdateIdentityProviderCommand(update));
      return;
    }
    // A provider's type cannot change in place: replace it, and offer it again if it was offered.
    const wasEnabled = current !== null && (await this.#client()).offered.includes(name);
    if (current !== null) await this.remove(name);
    await this.#send('CreateIdentityProvider', new CreateIdentityProviderCommand(fields));
    if (wasEnabled) await this.setEnabled(name, true);
  }

  async remove(name: string): Promise<void> {
    await this.setEnabled(name, false);
    try {
      await this.#o.client.send(
        new DeleteIdentityProviderCommand({ UserPoolId: this.#o.userPoolId, ProviderName: name }),
      );
    } catch (error) {
      if (isNotFound(error)) return;
      throw classifyAwsError('Cognito', 'DeleteIdentityProvider', error);
    }
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    if (enabled && !(await this.#exists(name))) {
      throw new SpurError('NOT_FOUND', 'Unknown identity provider');
    }
    const { client, offered } = await this.#client();
    if (offered.includes(name) === enabled) return;
    const next = enabled ? [...offered, name] : offered.filter((p) => p !== name);
    const copied = Object.fromEntries(
      CLIENT_FIELDS.flatMap((field) =>
        client[field] === undefined ? [] : [[field, client[field]]],
      ),
    );
    await this.#send(
      'UpdateUserPoolClient',
      new UpdateUserPoolClientCommand({
        ...copied,
        UserPoolId: this.#o.userPoolId,
        ClientId: this.#o.clientId,
        SupportedIdentityProviders: next,
      }),
    );
  }

  /** The console's app client as Cognito describes it, and the providers it offers. */
  async #client() {
    const out = await this.#send<{
      UserPoolClient?: Partial<Record<(typeof CLIENT_FIELDS)[number], unknown>>;
    }>(
      'DescribeUserPoolClient',
      new DescribeUserPoolClientCommand({
        UserPoolId: this.#o.userPoolId,
        ClientId: this.#o.clientId,
      }),
    );
    const client = out.UserPoolClient ?? {};
    return { client, offered: (client.SupportedIdentityProviders as string[] | undefined) ?? [] };
  }

  async #exists(name: string): Promise<boolean> {
    return (await this.#describe(name)) !== null;
  }

  /** The provider's type, or null when the pool has no provider of this name. */
  async #describe(name: string): Promise<string | null> {
    try {
      const out = (await this.#o.client.send(
        new DescribeIdentityProviderCommand({ UserPoolId: this.#o.userPoolId, ProviderName: name }),
      )) as { IdentityProvider?: { ProviderType?: string } };
      return out.IdentityProvider?.ProviderType ?? null;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw classifyAwsError('Cognito', 'DescribeIdentityProvider', error);
    }
  }
}

/** The adapter over the SDK client of `region` (two attempts, as the other API clients). */
export function createCognitoIdentityProviderAdmin(options: {
  region: string;
  userPoolId: string;
  clientId: string;
  logger?: Logger;
}): CognitoIdentityProviderAdmin {
  return new CognitoIdentityProviderAdmin({
    ...options,
    client: new CognitoIdentityProviderClient({ region: options.region, maxAttempts: 2 }),
  });
}
