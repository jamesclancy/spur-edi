import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_PROPERTIES,
  buildIndexTemplate,
  buildIsmPolicy,
  DEFAULT_METADATA_RETENTION_DAYS,
  FILENAME_ANALYZER,
  LOWERCASE_NORMALIZER,
} from '../src/template.ts';
import { INDEX_DOC_FIELDS } from '../src/to-doc.ts';

describe('section 7 index template', () => {
  const template = buildIndexTemplate();

  it('section 7 applies to every monthly artifacts index', () => {
    expect(template.index_patterns).toEqual(['artifacts-*']);
  });

  it('section 7 maps every ArtifactIndexDoc field with strict dynamic mapping', () => {
    expect(Object.keys(ARTIFACT_PROPERTIES).sort()).toEqual([...INDEX_DOC_FIELDS].sort());
    expect(template.template.mappings.dynamic).toBe('strict');
    expect(template.template.mappings._routing).toEqual({ required: true });
  });

  it('section 7 filename is text and keyword; refs are lowercase keywords; times are dates', () => {
    const p = ARTIFACT_PROPERTIES;
    expect(p.filename.type).toBe('text');
    expect(p.filename.analyzer).toBe(FILENAME_ANALYZER);
    expect(p.filename.fields.keyword.type).toBe('keyword');
    expect(p.businessRef).toEqual({ type: 'keyword', normalizer: LOWERCASE_NORMALIZER });
    expect(p.controlRef).toEqual({ type: 'keyword', normalizer: LOWERCASE_NORMALIZER });
    expect(p.tenantId.type).toBe('keyword');
    for (const f of ['createdAt', 'updatedAt', 'ackDueAt'] as const) expect(p[f].type).toBe('date');
    expect(p.error.properties.details).toEqual({ type: 'object', enabled: false });
    const analysis = template.template.settings.analysis;
    expect(analysis.analyzer[FILENAME_ANALYZER].filter).toEqual(['lowercase']);
    expect(analysis.normalizer[LOWERCASE_NORMALIZER].filter).toEqual(['lowercase']);
  });

  it('section 7 shard and replica counts are configurable', () => {
    const local = buildIndexTemplate({ shards: 2, replicas: 0 });
    expect(local.template.settings.number_of_shards).toBe(2);
    expect(local.template.settings.number_of_replicas).toBe(0);
  });
});

describe('REQ-BLOB-003 index lifecycle policy', () => {
  it('REQ-BLOB-003 deletes artifact indices after 400 days by default', () => {
    expect(DEFAULT_METADATA_RETENTION_DAYS).toBe(400);
    const { policy } = buildIsmPolicy();
    expect(policy.ism_template).toEqual([{ index_patterns: ['artifacts-*'], priority: 100 }]);
    expect(policy.states[0]?.transitions).toEqual([
      { state_name: 'delete', conditions: { min_index_age: '400d' } },
    ]);
    expect(policy.states[1]?.actions).toEqual([{ delete: {} }]);
  });

  it('REQ-BLOB-003 retention is configurable and must be positive', () => {
    expect(buildIsmPolicy(30).policy.states[0]?.transitions[0]?.conditions.min_index_age).toBe(
      '30d',
    );
    expect(() => buildIsmPolicy(0)).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() => buildIsmPolicy(1.5)).toThrow(/positive/);
  });
});
