import { describe, expect, it } from 'vitest';
import {
  grammarMarkers,
  parseGrammarYaml,
  toYaml,
  userErrorMarkers,
} from '../src/lib/grammars/yaml';
import { globexOverlay } from './fixtures/grammars';

const valid = toYaml(globexOverlay);

describe('grammar YAML markers (WP-510 AC1, AC2)', () => {
  it('REQ-GRM-001 a valid grammar has no markers', () => {
    expect(grammarMarkers(valid)).toEqual([]);
  });

  it('REQ-GRM-001 YAML that breaks grammar.v1.json marks the offending line with the schema path', () => {
    const broken = valid.replace('version: 2', 'version: two');
    const line = broken.split('\n').findIndex((l) => l.startsWith('version: two')) + 1;
    const markers = grammarMarkers(broken);
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({ startLine: line, path: '/version' });
    expect(markers[0]?.message).toContain('/version');
  });

  it('REQ-GRM-001 a nested violation points at the nested key', () => {
    const broken = valid.replace('type: AN', 'type: XX');
    const line = broken.split('\n').findIndex((l) => l.includes('type: XX')) + 1;
    const [marker] = grammarMarkers(broken);
    expect(marker?.path).toBe('/records/NAD/fields/0/type');
    expect(marker?.startLine).toBe(line);
  });

  it('REQ-GRM-001 an unknown key is marked on that key', () => {
    const broken = `${valid}colour: blue\n`;
    const [marker] = grammarMarkers(broken);
    expect(marker?.path).toBe('/colour');
    expect(marker?.startLine).toBe(broken.split('\n').indexOf('colour: blue') + 1);
  });

  it('REQ-GRM-001 fixing the YAML clears the marker', () => {
    expect(grammarMarkers(valid.replace('version: 2', 'version: two'))).toHaveLength(1);
    expect(grammarMarkers(valid)).toHaveLength(0);
  });

  it('REQ-GRM-001 a YAML syntax error is marked where it occurs', () => {
    const markers = grammarMarkers('grammar: 1\neditype: [edifact\n');
    expect(markers.length).toBeGreaterThan(0);
    expect(markers[0]?.path).toBe('');
    expect(markers[0]?.startLine).toBeGreaterThanOrEqual(2);
  });

  it('REQ-GRM-001 parseGrammarYaml returns the JSON body sent on save', () => {
    expect(parseGrammarYaml(valid)).toEqual({ ok: true, value: globexOverlay });
    expect(parseGrammarYaml('a: [').ok).toBe(false);
  });

  it('REQ-API-004 a UserError with a body path becomes a marker on the matching YAML node', () => {
    const markers = userErrorMarkers(valid, [
      {
        field: ['input', 'body', 'records', 'NAD', 'fields', '0', 'max'],
        code: 'X',
        message: 'Too long',
      },
      { field: ['input', 'messageType'], code: 'Y', message: 'Taken' },
      { field: null, code: 'Z', message: 'General' },
    ]);
    const maxLine = valid.split('\n').findIndex((l) => /^\s+max: 3$/.test(l)) + 1;
    expect(markers[0]).toMatchObject({
      path: '/records/NAD/fields/0/max',
      startLine: maxLine,
      message: 'X: Too long (/records/NAD/fields/0/max)',
    });
    expect(markers[1]).toMatchObject({ path: '/messageType' });
    expect(markers[2]).toMatchObject({ path: '', startLine: 1 });
  });
});
