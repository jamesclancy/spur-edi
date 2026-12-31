import { AdminGetUserCommand } from '@aws-sdk/client-cognito-identity-provider';
import { COGNITO_AMR_CLAIM } from '@spur/adapters-local';
import { describe, expect, it } from 'vitest';
import {
  AMR_CLAIM,
  type CognitoUserReader,
  cognitoMfaLookup,
  createPreTokenMfaHandler,
  type MfaLookup,
} from '../src/pre-token-mfa.ts';

// WP-711 AC6, CR-041, Q-947, Q-948, Q-949: the Cognito pre-token-generation
// trigger (event version 2). Event shapes follow the Cognito developer guide's version 2 example.

const POOL = 'us-east-1_EXAMPLE';

/** A version 2 event for a Cognito-native user, as the user pool sends it. */
function nativeEvent(triggerSource = 'TokenGeneration_HostedAuth', userName = 'a1b2c3d4-user') {
  const userAttributes: Record<string, string> = {
    sub: 'a1b2c3d4-user',
    'cognito:user_status': 'CONFIRMED',
    email_verified: 'true',
    email: 'ada@example.com',
  };
  return {
    version: '2',
    triggerSource,
    region: 'us-east-1',
    userPoolId: POOL,
    userName,
    callerContext: { awsSdkVersion: 'aws-sdk-unknown-unknown', clientId: '1example23456789' },
    request: {
      userAttributes,
      groupConfiguration: { groupsToOverride: [], iamRolesToOverride: [], preferredRole: null },
      scopes: ['openid', 'email', 'profile'],
    },
    response: { claimsAndScopeOverrideDetails: null },
  };
}

/** A version 2 event for a user who signed in through a SAML provider. */
function federatedEvent() {
  const event = nativeEvent('TokenGeneration_HostedAuth', 'ExampleIdP_ada@example.com');
  event.request.userAttributes = {
    ...event.request.userAttributes,
    'cognito:user_status': 'EXTERNAL_PROVIDER',
    identities: JSON.stringify([
      { userId: 'ada@example.com', providerName: 'ExampleIdP', providerType: 'SAML' },
    ]),
  };
  return event;
}

const MFA_ADDED = {
  claimsAndScopeOverrideDetails: {
    accessTokenGeneration: { claimsToAddOrOverride: { [AMR_CLAIM]: ['mfa'] } },
  },
};

function lookup(answer: boolean | Error) {
  const calls: { userPoolId: string; userName: string }[] = [];
  const fake: MfaLookup = {
    async usesTotp(userPoolId, userName) {
      calls.push({ userPoolId, userName });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { fake, calls };
}

function capture() {
  const lines: { message: string; data?: Record<string, unknown> }[] = [];
  const at = (message: string, data?: Record<string, unknown>) => {
    lines.push({ message, ...(data ? { data } : {}) });
  };
  return { lines, info: at, warn: at, error: at };
}

describe('WP-711 AC6 pre-token-generation handler', () => {
  it('WP-711 Q-947 writes the claim the OIDC verifier reads', () => {
    expect(AMR_CLAIM).toBe(COGNITO_AMR_CLAIM);
  });

  it.each(['TokenGeneration_HostedAuth', 'TokenGeneration_Authentication'])(
    'WP-711 AC6 adds amr mfa to the access token for a user with a registered TOTP factor (%s)',
    async (source) => {
      const { fake, calls } = lookup(true);
      const out = await createPreTokenMfaHandler({ lookup: fake })(nativeEvent(source));
      expect(out.response).toEqual(MFA_ADDED);
      expect(calls).toEqual([{ userPoolId: POOL, userName: 'a1b2c3d4-user' }]);
    },
  );

  it('WP-711 AC6 adds nothing for a user without a TOTP factor', async () => {
    const event = nativeEvent();
    const out = await createPreTokenMfaHandler({ lookup: lookup(false).fake })(event);
    expect(out).toEqual(nativeEvent());
  });

  it.each([
    'TokenGeneration_RefreshTokens',
    'TokenGeneration_NewPasswordChallenge',
    'TokenGeneration_AuthenticateDevice',
    'TokenGeneration_ClientCredentials',
    'TokenGeneration_Something_New',
  ])(
    'WP-711 Q-949 adds nothing, and asks nothing, for %s, which need not have used the factor',
    async (source) => {
      const { fake, calls } = lookup(true);
      const out = await createPreTokenMfaHandler({ lookup: fake })(nativeEvent(source));
      expect(out).toEqual(nativeEvent(source));
      expect(calls).toEqual([]);
    },
  );

  it('WP-711 CR-041 a federated user gets no MFA claim, even when linked to a user with TOTP', async () => {
    const { fake, calls } = lookup(true);
    // WP-810: only the provider claim (pre-token-provider.test.ts).
    const providerOnly = {
      claimsAndScopeOverrideDetails: {
        accessTokenGeneration: { claimsToAddOrOverride: { spur_idp: 'ExampleIdP' } },
      },
    };
    const out = await createPreTokenMfaHandler({ lookup: fake })(federatedEvent());
    expect(out.response).toEqual(providerOnly);
    expect(calls).toEqual([]);
    const linked = nativeEvent();
    linked.request.userAttributes = {
      ...linked.request.userAttributes,
      identities: federatedEvent().request.userAttributes.identities as string,
    };
    expect((await createPreTokenMfaHandler({ lookup: fake })(linked)).response).toEqual(
      providerOnly,
    );
  });

  it('WP-711 REQ-SEC-002 fails closed: a lookup error adds nothing and logs no user', async () => {
    const logger = capture();
    const failing = lookup(new Error('AccessDenied for user a1b2c3d4-user'));
    const out = await createPreTokenMfaHandler({ lookup: failing.fake, logger })(nativeEvent());
    expect(out).toEqual(nativeEvent());
    expect(logger.lines).toEqual([{ message: 'pre_token.mfa_lookup_failed', data: {} }]);
    expect(JSON.stringify(logger.lines)).not.toContain('a1b2c3d4');
  });

  it.each([
    ['not an object', 'event'],
    ['no userName', { ...nativeEvent(), userName: '' }],
    ['no user pool', { ...nativeEvent(), userPoolId: undefined }],
    ['no request', { ...nativeEvent(), request: undefined }],
  ])(
    'WP-711 REQ-SEC-002 fails closed on a malformed event (%s): returned as given, no claim',
    async (_, event) => {
      const { fake, calls } = lookup(true);
      const logger = capture();
      const out = await createPreTokenMfaHandler({ lookup: fake, logger })(event);
      expect(out).toBe(event);
      expect(calls).toEqual([]);
      expect(logger.lines.map((l) => l.message)).toEqual(['pre_token.event_invalid']);
    },
  );

  it('WP-711 CR-041 an amr claim already in the response is never kept or widened by the handler', async () => {
    const event = {
      ...nativeEvent(),
      response: {
        claimsAndScopeOverrideDetails: {
          accessTokenGeneration: { claimsToAddOrOverride: { [AMR_CLAIM]: ['mfa'], keep: 'x' } },
        },
      },
    };
    const out = await createPreTokenMfaHandler({ lookup: lookup(false).fake })(event);
    expect(out.response).toEqual({
      claimsAndScopeOverrideDetails: {
        accessTokenGeneration: { claimsToAddOrOverride: { keep: 'x' } },
      },
    });
  });
});

describe('WP-711 Q-948 cognitoMfaLookup over AdminGetUser', () => {
  function reader(output: Record<string, unknown>) {
    const sent: AdminGetUserCommand[] = [];
    const client: CognitoUserReader = {
      async send(command) {
        sent.push(command);
        return output;
      },
    };
    return { client, sent };
  }

  it('WP-711 AC6 TOTP counts when it is enabled and preferred', async () => {
    const { client, sent } = reader({
      UserMFASettingList: ['SOFTWARE_TOKEN_MFA'],
      PreferredMfaSetting: 'SOFTWARE_TOKEN_MFA',
    });
    expect(await cognitoMfaLookup({ region: 'us-east-1', client }).usesTotp(POOL, 'u1')).toBe(true);
    expect(sent[0]).toBeInstanceOf(AdminGetUserCommand);
    expect(sent[0]?.input).toEqual({ UserPoolId: POOL, Username: 'u1' });
  });

  it.each([
    [{}],
    [{ UserMFASettingList: [] }],
    [{ UserMFASettingList: ['SOFTWARE_TOKEN_MFA'] }],
    [{ PreferredMfaSetting: 'SOFTWARE_TOKEN_MFA' }],
    [{ UserMFASettingList: ['SMS_MFA'], PreferredMfaSetting: 'SMS_MFA' }],
    [{ UserMFASettingList: ['EMAIL_OTP'], PreferredMfaSetting: 'SOFTWARE_TOKEN_MFA' }],
  ])('WP-711 AC6 anything else is no TOTP: %j', async (output) => {
    const { client } = reader(output);
    expect(await cognitoMfaLookup({ region: 'us-east-1', client }).usesTotp(POOL, 'u1')).toBe(
      false,
    );
  });
});
