import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

type Statement = { Principal?: unknown; Condition?: unknown; Effect: string };

function hasWildcard(principal: unknown): boolean {
  if (principal === '*') return true;
  if (typeof principal !== 'object' || principal === null) return false;
  return Object.values(principal).some((v) => (Array.isArray(v) ? v.includes('*') : v === '*'));
}

describe.each(ENVIRONMENT_NAMES)('keys stack (%s)', (name) => {
  it('REQ-SEC-003 REQ-SEC-011 AC5 one customer-managed key with rotation and an alias', () => {
    const { keys } = synthEnvironment(name).templates;
    keys.resourceCountIs('AWS::KMS::Key', 1);
    keys.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
    keys.resourceCountIs('AWS::KMS::Alias', 1);
    keys.hasResourceProperties('AWS::KMS::Alias', { AliasName: `alias/spur-${name}` });
  });

  it('REQ-SEC-011 AC5 the key policy has no wildcard principal without a condition', () => {
    const { keys } = synthEnvironment(name).templates;
    const key = Object.values(
      keys.findResources('AWS::KMS::Key') as Record<
        string,
        { Properties: { KeyPolicy: { Statement: Statement[] } } }
      >,
    )[0];
    const statements = key?.Properties.KeyPolicy.Statement ?? [];
    expect(statements.length).toBeGreaterThan(0);
    for (const s of statements) {
      if (hasWildcard(s.Principal)) expect(s.Condition).toBeDefined();
    }
  });

  it('NFR-12 AC5 the key is retained where the config retains resources', () => {
    const { keys } = synthEnvironment(name).templates;
    const policy = name === 'test' ? 'Delete' : 'Retain';
    keys.hasResource('AWS::KMS::Key', { DeletionPolicy: policy, UpdateReplacePolicy: policy });
  });
});

describe('REQ-SEC-011 the wildcard check', () => {
  it('REQ-SEC-011 finds a bare and a nested wildcard principal', () => {
    expect(hasWildcard('*')).toBe(true);
    expect(hasWildcard({ AWS: '*' })).toBe(true);
    expect(hasWildcard({ AWS: ['arn:aws:iam::1:root', '*'] })).toBe(true);
    expect(hasWildcard({ AWS: 'arn:aws:iam::1:root' })).toBe(false);
  });
});
