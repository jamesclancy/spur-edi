import {
  AdminGetUserCommand,
  type AdminGetUserCommandOutput,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import type { Logger } from '@spur/adapters-local';
import { z } from 'zod';

// CR-041 section 4: the Cognito pre-token-generation trigger (event version 2, which customizes
// access tokens). It states MFA in the access token only when the sign-in must have used it.

/**
 * Q-947: the claim the trigger writes. Cognito refuses to add or override `amr`, so the
 * trigger writes the RFC 8176 values under `spur_amr`, which the OIDC verifier reads as `amr`
 * (`COGNITO_AMR_CLAIM` in adapters-local; a test keeps the two equal). A literal, so loading
 * this module reads nothing from adapters-local.
 */
export const AMR_CLAIM = 'spur_amr';

/**
 * Q-949: the sign-ins after which a user with an enabled, preferred TOTP factor has passed
 * its challenge (a pool with MFA `OPTIONAL` prompts for it at every sign-in). A token refresh,
 * a device sign-in, the first sign-in of an admin-created user and a machine token add nothing,
 * since none of them need have used the factor; neither does any source Cognito adds later.
 */
export const MFA_TRIGGER_SOURCES: readonly string[] = [
  'TokenGeneration_HostedAuth',
  'TokenGeneration_Authentication',
];

/**
 * A local no-op logger: a value import from `@spur/adapters-local` would pull its whole barrel
 * (the codec stack) into the trigger's bundle, which runs on the sign-in path. Types only.
 */
const noLogs: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** Whether a user pool user has TOTP enabled and preferred. Rejects when it cannot tell. */
export interface MfaLookup {
  usesTotp(userPoolId: string, userName: string): Promise<boolean>;
}

/** The part of the SDK client the lookup uses; tests pass a recording fake. */
export interface CognitoUserReader {
  send(
    command: AdminGetUserCommand,
  ): Promise<Pick<AdminGetUserCommandOutput, 'UserMFASettingList' | 'PreferredMfaSetting'>>;
}

const TOTP = 'SOFTWARE_TOKEN_MFA';

/**
 * Q-948: `MfaLookup` over Cognito's `AdminGetUser`, the only source of a user's MFA settings
 * (the trigger's event carries none). TOTP counts when it is both activated and the preferred
 * method, which is when Cognito challenges for it.
 */
export function cognitoMfaLookup(options: {
  region: string;
  client?: CognitoUserReader;
}): MfaLookup {
  // Two attempts: Cognito waits five seconds for the trigger in all.
  const client =
    options.client ?? new CognitoIdentityProviderClient({ region: options.region, maxAttempts: 2 });
  return {
    async usesTotp(userPoolId, userName) {
      const user = await client.send(
        new AdminGetUserCommand({ UserPoolId: userPoolId, Username: userName }),
      );
      return (user.UserMFASettingList ?? []).includes(TOTP) && user.PreferredMfaSetting === TOTP;
    },
  };
}

/** The fields of a version 2 event the handler reads; everything else passes through. */
const eventSchema = z.looseObject({
  triggerSource: z.string(),
  userPoolId: z.string().min(1),
  userName: z.string().min(1),
  request: z.looseObject({
    userAttributes: z.record(z.string(), z.unknown()).optional(),
  }),
  response: z
    .looseObject({
      claimsAndScopeOverrideDetails: z
        .looseObject({
          accessTokenGeneration: z
            .looseObject({ claimsToAddOrOverride: z.record(z.string(), z.unknown()).nullish() })
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
});
type PreTokenEvent = z.infer<typeof eventSchema>;

/**
 * Q-949: a user who signed in through a federated provider, or a native user linked to one:
 * Cognito offers them no factor of its own, so its TOTP setting says nothing about the sign-in.
 */
function federated(attributes: Record<string, unknown>): boolean {
  const identities = attributes.identities;
  return (
    attributes['cognito:user_status'] === 'EXTERNAL_PROVIDER' ||
    (typeof identities === 'string' && identities.trim() !== '' && identities.trim() !== '[]')
  );
}

/**
 * CR-091 section 2, WP-810: the claim that names the provider the user signed in through. The
 * OIDC verifier reads it as `Principal.identityProvider` (`COGNITO_IDP_CLAIM` in adapters-local;
 * a test keeps the two equal).
 */
export const IDP_CLAIM = 'spur_idp';

/** Tenant provider names start with this (CR-091, Q-1067); CDK refuses it for platform ones. */
const TENANT_PROVIDER_PREFIX = 'spur-';

const identitiesSchema = z.array(z.looseObject({ providerName: z.string().min(1) }));

/** Thrown when the user's identities cannot be read: the sign-in fails rather than go unbound. */
export class IdentitiesUnreadable extends Error {
  constructor() {
    super('The user identities attribute cannot be read');
  }
}

/**
 * WP-810 AC5: the provider name from the `identities` attribute only, which Cognito keeps and no
 * app client can write; no other attribute, request field or earlier claim is read. Undefined
 * for a user with no linked identity (the platform sign-in). Several names are refused when any
 * is a tenant's (fail closed: Spur never links identities, so this is not a real sign-in); for
 * platform providers alone the first in sort order is named.
 */
export function providerOf(attributes: Record<string, unknown>): string | undefined {
  const raw = attributes.identities;
  if (raw === undefined || (typeof raw === 'string' && ['', '[]'].includes(raw.trim()))) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new IdentitiesUnreadable();
  }
  const identities = identitiesSchema.safeParse(parsed);
  if (!identities.success) throw new IdentitiesUnreadable();
  const names = [...new Set(identities.data.map((i) => i.providerName))].sort();
  if (names.length > 1 && names.some((n) => n.toLowerCase().startsWith(TENANT_PROVIDER_PREFIX))) {
    throw new IdentitiesUnreadable();
  }
  return names[0];
}

/**
 * The event with the MFA claim set to `['mfa']` (true) or removed (false), and the provider
 * claim set to `provider` or removed; other claims kept.
 */
function withClaims(
  event: PreTokenEvent,
  mfa: boolean,
  provider: string | undefined,
): PreTokenEvent {
  const details = event.response?.claimsAndScopeOverrideDetails;
  const access = details?.accessTokenGeneration;
  const { [AMR_CLAIM]: had, [IDP_CLAIM]: hadIdp, ...claims } = access?.claimsToAddOrOverride ?? {};
  if (!mfa && had === undefined && provider === undefined && hadIdp === undefined) return event;
  return {
    ...event,
    response: {
      ...event.response,
      claimsAndScopeOverrideDetails: {
        ...details,
        accessTokenGeneration: {
          ...access,
          claimsToAddOrOverride: {
            ...claims,
            ...(mfa ? { [AMR_CLAIM]: ['mfa'] } : {}),
            ...(provider === undefined ? {} : { [IDP_CLAIM]: provider }),
          },
        },
      },
    },
  };
}

/**
 * The trigger (CR-041, WP-711 AC6; CR-091, WP-810). For MFA it fails closed: a malformed event, a federated user, a
 * sign-in that need not have used the factor, or a lookup that fails all add no claim, so such a
 * session is refused by a tenant that requires MFA, and the sign-in itself still succeeds.
 * The provider claim fails closed the other way: identities it cannot read fail the sign-in, so
 * a tenant provider's user never gets an unbound token. Logs name the failure only, never the user.
 */
export function createPreTokenMfaHandler(deps: { lookup: MfaLookup; logger?: Logger }) {
  const logger = deps.logger ?? noLogs;
  return async <E>(input: E): Promise<E> => {
    const parsed = eventSchema.safeParse(input);
    if (!parsed.success) {
      logger.warn('pre_token.event_invalid', {});
      return input;
    }
    const event = parsed.data;
    const attributes = event.request.userAttributes ?? {};
    let provider: string | undefined;
    try {
      // WP-810: on every token, refreshes included, so a refreshed token stays bound.
      provider = providerOf(attributes);
    } catch (error) {
      logger.warn('pre_token.identities_unreadable', {});
      throw error;
    }
    let mfa = false;
    if (MFA_TRIGGER_SOURCES.includes(event.triggerSource) && !federated(attributes)) {
      try {
        mfa = await deps.lookup.usesTotp(event.userPoolId, event.userName);
      } catch {
        logger.warn('pre_token.mfa_lookup_failed', {});
      }
    }
    const out = withClaims(event, mfa, provider);
    return out === event ? input : (out as E);
  };
}
