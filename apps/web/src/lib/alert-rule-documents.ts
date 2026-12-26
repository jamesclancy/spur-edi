import { graphql } from '../gql';

// Typed documents for the alert rules screen (CR-042). A webhook URL is only ever sent, in
// `SetAlertRuleWebhook`; no document can read one back (REQ-CH-004).

export const AlertRulesQuery = graphql(`
  query AlertRules {
    alertRules {
      name
      errorCodes
      partnerIds
      ackOverdue
      notifyKind
      emailTo
      webhookSet
    }
  }
`);

export const SetAlertRulesMutation = graphql(`
  mutation SetAlertRules($rules: [AlertRuleInput!]!) {
    setAlertRules(rules: $rules) {
      rules {
        name
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const SetAlertRuleWebhookMutation = graphql(`
  mutation SetAlertRuleWebhook($name: String!, $url: String!) {
    setAlertRuleWebhook(name: $name, url: $url) {
      rules {
        name
        webhookSet
      }
      errors {
        field
        code
        message
      }
    }
  }
`);
