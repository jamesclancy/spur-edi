import { graphql } from '../gql';

/**
 * WP-810 (CR-091): the one public query, sent before sign-in without credentials. One root field
 * and no alias, so a request costs exactly one lookup of the shared anonymous window (Q-1065).
 */
export const SignInOptionsQuery = graphql(`
  query SignInOptions($email: String!) {
    signInOptions(email: $email)
  }
`);

// WP-810 deliverable 5: the tenant's own provider and domains (CR-091), Admin only. The client
// secret is sent in `SetTenantIdentityProvider` and never read back.
export const TenantIdentityProviderQuery = graphql(`
  query TenantIdentityProvider {
    tenantIdentityProvider {
      type
      enabled
      domains {
        domain
        verified
        txtRecordName
        txtRecordValue
      }
    }
  }
`);

export const SetTenantIdentityProviderMutation = graphql(`
  mutation SetTenantIdentityProvider($input: IdentityProviderInput!) {
    setTenantIdentityProvider(input: $input) {
      provider {
        type
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const SetTenantIdentityProviderEnabledMutation = graphql(`
  mutation SetTenantIdentityProviderEnabled($enabled: Boolean!) {
    setTenantIdentityProviderEnabled(enabled: $enabled) {
      provider {
        enabled
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const ClaimEmailDomainMutation = graphql(`
  mutation ClaimEmailDomain($domain: String!) {
    claimEmailDomain(domain: $domain) {
      provider {
        type
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const VerifyEmailDomainMutation = graphql(`
  mutation VerifyEmailDomain($domain: String!) {
    verifyEmailDomain(domain: $domain) {
      provider {
        type
      }
      errors {
        field
        code
        message
      }
    }
  }
`);
