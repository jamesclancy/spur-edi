import { graphql } from '../gql';

/** The signed-in user and their tenants; the shell issues it on the server and the client. */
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
