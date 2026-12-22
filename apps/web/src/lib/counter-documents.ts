import { graphql } from '../gql';

// Typed documents for the Counters and state screen (WP-523, section 13).

export const ConfigCountersQuery = graphql(`
  query ConfigCounters($prefix: String) {
    counters(prefix: $prefix) {
      key
      value
    }
  }
`);

export const ResetCounterMutation = graphql(`
  mutation ResetCounter($key: String!, $value: Int!, $confirm: String!) {
    resetCounter(key: $key, value: $value, confirm: $confirm) {
      counter {
        key
        value
      }
      errors {
        field
        code
        message
      }
    }
  }
`);
