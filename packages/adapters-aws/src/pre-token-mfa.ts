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

/** The event with the claim set to `['mfa']` (true) or removed (false), other claims kept. */
function withClaim(event: PreTokenEvent, mfa: boolean): PreTokenEvent {
  const details = event.response?.claimsAndScopeOverrideDetails;
  const access = details?.accessTokenGeneration;
  const { [AMR_CLAIM]: had, ...claims } = access?.claimsToAddOrOverride ?? {};
  if (!mfa && had === undefined) return event;
  return {
    ...event,
    response: {
      ...event.response,
      claimsAndScopeOverrideDetails: {
        ...details,
        accessTokenGeneration: {
          ...access,
          claimsToAddOrOverride: mfa ? { ...claims, [AMR_CLAIM]: ['mfa'] } : claims,
        },
      },
    },
  };
}

/**
 * The trigger (CR-041, WP-711 AC6). It fails closed: a malformed event, a federated user, a
 * sign-in that need not have used the factor, or a lookup that fails all add no claim, so such a
 * session is refused by a tenant that requires MFA, and the sign-in itself still succeeds.
 * Logs name the failure only, never the user.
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
    let mfa = false;
    if (
      MFA_TRIGGER_SOURCES.includes(event.triggerSource) &&
      !federated(event.request.userAttributes ?? {})
    ) {
      try {
        mfa = await deps.lookup.usesTotp(event.userPoolId, event.userName);
      } catch {
        logger.warn('pre_token.mfa_lookup_failed', {});
      }
    }
    const out = withClaim(event, mfa);
    return out === event ? input : (out as E);
  };
}
