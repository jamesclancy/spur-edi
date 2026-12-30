import { graphql } from '../gql';

// Typed documents for the admin screens (WP-512, section 13): users, API keys, config bundles
// and the audit log. The API key secret is read only from `CreateApiKey` (REQ-SEC-005).

// REQ-API-007: the default page of 50 keeps the cost of the scopes within the limit (Q-179).
export const AdminMembersQuery = graphql(`
  query AdminMembers($first: Int = 50, $after: String) {
    members(first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          role
          user {
            id
            email
            name
          }
          scope {
            partners {
              id
              code
              name
            }
            partnerGroups {
              id
              code
              name
            }
          }
        }
      }
    }
  }
`);

export const InviteUserMutation = graphql(`
  mutation InviteUser($email: String!, $role: Role!, $scope: MembershipScopeInput) {
    inviteUser(email: $email, role: $role, scope: $scope) {
      membership {
        role
        user {
          id
          email
        }
      }
      invitation {
        id
        email
        expiresAt
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const SetRoleMutation = graphql(`
  mutation SetRole($userId: ID!, $role: Role!) {
    setRole(userId: $userId, role: $role) {
      membership {
        role
        user {
          id
        }
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

/**
 * CR-090 (WP-808): sets or clears (null) a member's partner scope. The API refuses a scope on an
 * Admin or Developer (REQ-SEC-015).
 */
export const SetMemberScopeMutation = graphql(`
  mutation SetMemberScope($userId: ID!, $scope: MembershipScopeInput) {
    setMemberScope(userId: $userId, scope: $scope) {
      membership {
        role
        user {
          id
        }
        scope {
          partners {
            id
          }
          partnerGroups {
            id
          }
        }
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

/** CR-087 (WP-803): removes a member; the last admin is refused with a UserError. */
export const RemoveMemberMutation = graphql(`
  mutation RemoveMember($userId: ID!) {
    removeMember(userId: $userId) {
      deletedId
      errors {
        field
        code
        message
      }
    }
  }
`);

/** CR-041: turns the tenant's MFA requirement on or off (admins; turning on needs MFA). */
export const SetTenantMfaRequiredMutation = graphql(`
  mutation SetTenantMfaRequired($required: Boolean!) {
    setTenantMfaRequired(required: $required) {
      tenant {
        id
        mfaRequired
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

/** CR-094: whether the tenant lets the MCP server return payload content (admins' users screen). */
export const TenantMcpPayloadAccessQuery = graphql(`
  query TenantMcpPayloadAccess {
    me {
      memberships {
        tenant {
          id
          slug
          mcpPayloadAccess
        }
      }
    }
  }
`);

/** CR-094: turns MCP payload access on or off (admins; turning on needs the console's warning). */
export const SetTenantMcpPayloadAccessMutation = graphql(`
  mutation SetTenantMcpPayloadAccess($enabled: Boolean!) {
    setTenantMcpPayloadAccess(enabled: $enabled) {
      tenant {
        id
        mcpPayloadAccess
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const AdminApiKeysQuery = graphql(`
  query AdminApiKeys {
    apiKeys {
      id
      name
      scopes
      lastUsedAt
      revokedAt
      createdBy {
        id
        email
        name
      }
    }
  }
`);

export const CreateApiKeyMutation = graphql(`
  mutation CreateApiKey($name: String!, $scopes: [String!]!) {
    createApiKey(name: $name, scopes: $scopes) {
      apiKey {
        id
        name
      }
      secret
      errors {
        field
        code
        message
      }
    }
  }
`);

export const RevokeApiKeyMutation = graphql(`
  mutation RevokeApiKey($id: ID!) {
    revokeApiKey(id: $id) {
      deletedId
      errors {
        field
        code
        message
      }
    }
  }
`);

export const AdminBundlesQuery = graphql(`
  query AdminBundles {
    configBundles {
      id
      version
      sourceEnv
      createdAt
      createdBy {
        id
        email
        name
      }
    }
  }
`);

/** Presigned bundle URLs, read only when an admin follows a download link (REQ-API-005). */
export const BundleDownloadQuery = graphql(`
  query BundleDownload {
    configBundles {
      id
      downloadUrl
    }
  }
`);

/** The entities an export scope can name (section 13 `ConfigScopeInput`). */
export const BundleScopeOptionsQuery = graphql(`
  query BundleScopeOptions {
    partners(first: 200) {
      edges {
        node {
          id
          code
        }
      }
    }
    channels {
      id
      code
    }
    routes {
      id
      code
    }
    translationRules {
      id
      fromEditype
      fromMessageType
      alt
      priority
      mapping {
        code
      }
    }
    grammars {
      id
      editype
      messageType
      version
    }
    mappings {
      id
      code
    }
    codeLists {
      id
      code
    }
  }
`);

export const ExportConfigMutation = graphql(`
  mutation ExportConfig($scope: ConfigScopeInput!) {
    exportConfig(scope: $scope) {
      bundle {
        id
        version
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const CreateBundleUploadMutation = graphql(`
  mutation CreateBundleUpload($filename: String!) {
    createUpload(purpose: CONFIG_BUNDLE, filename: $filename) {
      uploadKey
      url
      headers
    }
  }
`);

export const PreviewConfigImportMutation = graphql(`
  mutation PreviewConfigImport($uploadKey: String!) {
    previewConfigImport(uploadKey: $uploadKey) {
      diffHash
      changes {
        entityType
        code
        action
        before
        after
      }
    }
  }
`);

export const ApplyConfigImportMutation = graphql(`
  mutation ApplyConfigImport($uploadKey: String!, $expectedDiffHash: String!) {
    applyConfigImport(uploadKey: $uploadKey, expectedDiffHash: $expectedDiffHash) {
      run {
        id
        status
        counts {
          pending
          ok
          error
        }
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const AuditEventsQuery = graphql(`
  query AuditEvents($filter: AuditFilter, $first: Int, $after: String) {
    auditEvents(filter: $filter, first: $first, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          id
          action
          entityType
          entityId
          before
          after
          at
          actor {
            id
            email
            name
          }
        }
      }
    }
  }
`);
