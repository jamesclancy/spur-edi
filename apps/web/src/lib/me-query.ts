import { graphql } from '../gql';

/**
 * The signed-in user and their tenants; the shell issues it on the server and the client. A
 * membership's `scope` is non-null when it is partner-scoped (REQ-SEC-015); its lists are empty
 * outside the request's tenant (Q-1042), so the console only asks whether there is one.
 */
export const ShellMeQuery = graphql(`
  query ShellMe {
    me {
      user {
        id
        email
        name
      }
      memberships {
        role
        scope {
          partners {
            id
          }
        }
        tenant {
          id
          slug
          name
          mfaRequired
        }
      }
    }
  }
`);
