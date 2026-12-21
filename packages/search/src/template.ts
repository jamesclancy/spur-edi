import { SpurError } from '@spur/domain';
import { INDEX_PATTERN } from './index-name.ts';
import type { IndexDocField } from './to-doc.ts';

// Section 7 search index: one template for every monthly `artifacts-YYYY.MM` index, and an ISM
// policy that deletes those indices after metadata retention (REQ-BLOB-003).

export const INDEX_TEMPLATE_NAME = 'spur-artifacts';
export const ISM_POLICY_ID = 'spur-artifacts-retention';
/** REQ-BLOB-003: metadata is kept 400 days by default. */
export const DEFAULT_METADATA_RETENTION_DAYS = 400;

/** Analyzer for `filename` as text: runs of letters and digits, lower case. */
export const FILENAME_ANALYZER = 'spur_filename';
/** Normalizer for `businessRef` and `controlRef` keywords. */
export const LOWERCASE_NORMALIZER = 'spur_lowercase';

const keyword = { type: 'keyword' } as const;
const date = { type: 'date', format: 'strict_date_optional_time' } as const;
const lowercaseKeyword = { type: 'keyword', normalizer: LOWERCASE_NORMALIZER } as const;

/** Mapping for every `ArtifactIndexDoc` field; `dynamic: strict` rejects anything else. */
export const ARTIFACT_PROPERTIES = {
  tenantId: keyword,
  id: keyword,
  kind: keyword,
  direction: keyword,
  stage: keyword,
  status: keyword,
  editype: keyword,
  messageType: keyword,
  fromPartnerId: keyword,
  toPartnerId: keyword,
  businessRef: lowercaseKeyword,
  controlRef: lowercaseKeyword,
  test: { type: 'boolean' },
  filename: {
    type: 'text',
    analyzer: FILENAME_ANALYZER,
    fields: { keyword: { type: 'keyword', ignore_above: 1024 } },
  },
  runId: keyword,
  routeId: keyword,
  channelId: keyword,
  parentIds: keyword,
  mappingVersionId: keyword,
  attempt: { type: 'integer' },
  error: {
    type: 'object',
    dynamic: 'strict',
    properties: {
      code: keyword,
      message: { type: 'text' },
      tenantCode: keyword,
      // Kept in the source for the detail view; never searched, so any shape is allowed.
      details: { type: 'object', enabled: false },
    },
  },
  ackState: keyword,
  ackDueAt: date,
  version: { type: 'long' },
  createdAt: date,
  updatedAt: date,
} as const satisfies Record<IndexDocField, unknown>;

export interface IndexTemplateOptions {
  shards?: number;
  replicas?: number;
}

/** Body for `PUT _index_template/spur-artifacts`. */
export function buildIndexTemplate(options: IndexTemplateOptions = {}) {
  return {
    index_patterns: [INDEX_PATTERN],
    priority: 100,
    template: {
      settings: {
        number_of_shards: options.shards ?? 1,
        number_of_replicas: options.replicas ?? 1,
        analysis: {
          tokenizer: {
            [FILENAME_ANALYZER]: { type: 'pattern', pattern: '[^\\p{L}\\p{N}]+' },
          },
          analyzer: {
            [FILENAME_ANALYZER]: {
              type: 'custom',
              tokenizer: FILENAME_ANALYZER,
              filter: ['lowercase'],
            },
          },
          normalizer: {
            [LOWERCASE_NORMALIZER]: { type: 'custom', filter: ['lowercase'] },
          },
        },
      },
      mappings: {
        dynamic: 'strict',
        // Every document is written and read with the tenant id as routing (REQ-SRCH-002).
        _routing: { required: true },
        properties: ARTIFACT_PROPERTIES,
      },
    },
  };
}

/** Body for `PUT _plugins/_ism/policies/spur-artifacts-retention`. */
export function buildIsmPolicy(retentionDays: number = DEFAULT_METADATA_RETENTION_DAYS) {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new SpurError('CONFIG_INVALID', 'Metadata retention must be a positive number of days', {
      details: { retentionDays },
    });
  }
  return {
    policy: {
      description: `Delete artifact indices ${retentionDays} days after creation (REQ-BLOB-003).`,
      default_state: 'hot',
      states: [
        {
          name: 'hot',
          actions: [],
          transitions: [
            { state_name: 'delete', conditions: { min_index_age: `${retentionDays}d` } },
          ],
        },
        { name: 'delete', actions: [{ delete: {} }], transitions: [] },
      ],
      ism_template: [{ index_patterns: [INDEX_PATTERN], priority: 100 }],
    },
  };
}
