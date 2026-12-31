import { graphql } from '../gql';

// Typed documents for the Translations config screen (WP-515, section 13).

export const ConfigTranslationRulesQuery = graphql(`
  query ConfigTranslationRules($filter: RuleFilter, $includeArchived: Boolean = false) {
    translationRules(filter: $filter, includeArchived: $includeArchived) {
      id
      fromEditype
      fromMessageType
      alt
      fromPartner {
        id
      }
      fromGroup {
        id
      }
      toPartner {
        id
      }
      toGroup {
        id
      }
      mapping {
        id
      }
      pinnedVersion {
        id
      }
      priority
      active
      archivedAt
    }
  }
`);

export const UpsertTranslationRuleMutation = graphql(`
  mutation UpsertTranslationRule($input: TranslationRuleInput!) {
    upsertTranslationRule(input: $input) {
      translationRule {
        id
      }
      errors {
        field
        code
        message
      }
    }
  }
`);

export const ResolveTranslationQuery = graphql(`
  query ResolveTranslation($input: ResolveTranslationInput!) {
    resolveTranslation(input: $input) {
      rule {
        id
        fromEditype
        fromMessageType
        alt
        fromPartner {
          id
        }
        fromGroup {
          id
        }
        toPartner {
          id
        }
        toGroup {
          id
        }
        mapping {
          id
        }
        pinnedVersion {
          id
        }
        priority
        active
      }
      score
      candidates {
        rule {
          id
          fromEditype
          fromMessageType
          alt
          fromPartner {
            id
          }
          fromGroup {
            id
          }
          toPartner {
            id
          }
          toGroup {
            id
          }
          mapping {
            id
          }
          pinnedVersion {
            id
          }
          priority
          active
        }
        score
      }
      errorCode
    }
  }
`);
