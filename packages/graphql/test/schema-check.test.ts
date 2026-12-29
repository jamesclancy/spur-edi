import { describe, expect, it } from 'vitest';
import {
  crFileName,
  isApprovedCr,
  schemaChangesSchema,
  unapprovedBreakingChanges,
} from '../src/schema-check.ts';
import { emitSdl } from '../src/sdl.ts';
import { repoFile } from './helpers.ts';

// A fixture "branch": the emitted schema with Partner.code removed.
const base = emitSdl();
const withoutPartnerCode = base.replace(/(type Partner \{[^}]*?)\n {2}code: String!/, '$1');
const allowFieldRemoval = schemaChangesSchema.parse({
  changes: [{ cr: 'CR-901', type: 'FIELD_REMOVED', path: 'Partner.code' }],
});
const none = schemaChangesSchema.parse({ changes: [] });

describe('graphql-inspector breaking change gate (REQ-API-001)', () => {
  it('REQ-API-001 the fixture branch really removes a field', () => {
    expect(withoutPartnerCode).not.toBe(base);
  });

  it('REQ-API-001 removing a field fails without an approved CR', async () => {
    const breaking = await unapprovedBreakingChanges(base, withoutPartnerCode, none, () => true);
    expect(breaking).toEqual([
      expect.objectContaining({ type: 'FIELD_REMOVED', path: 'Partner.code' }),
    ]);
  });

  it('REQ-API-001 removing a field passes when an approved CR lists it', async () => {
    const breaking = await unapprovedBreakingChanges(
      base,
      withoutPartnerCode,
      allowFieldRemoval,
      (cr) => cr === 'CR-901',
    );
    expect(breaking).toEqual([]);
  });

  it('REQ-API-001 a listed change still fails while its CR is not approved', async () => {
    const breaking = await unapprovedBreakingChanges(
      base,
      withoutPartnerCode,
      allowFieldRemoval,
      () => false,
    );
    expect(breaking).toHaveLength(1);
  });

  it('REQ-API-001 adding a field is not breaking', async () => {
    const added = base.replace('type Partner {', 'type Partner {\n  extra: String');
    expect(await unapprovedBreakingChanges(base, added, none, () => false)).toEqual([]);
  });

  it('REQ-API-001 a CR is approved only when its status line says so', () => {
    expect(isApprovedCr('# CR-001: x\nRaised by: Builder · Status: approved (2027-01-02)')).toBe(
      true,
    );
    expect(isApprovedCr('# CR-001: x\nStatus: proposed\nThis will be approved later.')).toBe(false);
  });

  it('REQ-API-001 WP-804 a CR is found by its id, with or without a title in the file name', () => {
    const names = ['CR-088-secret-store-delete.md', 'CR-089-email-invitations.md', 'CR-003.md'];
    expect(crFileName('CR-089', names)).toBe('CR-089-email-invitations.md');
    expect(crFileName('CR-003', names)).toBe('CR-003.md');
    expect(crFileName('CR-08', names)).toBeNull();
  });

  it('REQ-API-001 the committed schema-changes.json is valid', () => {
    expect(() =>
      schemaChangesSchema.parse(JSON.parse(repoFile('apps/api/schema-changes.json'))),
    ).not.toThrow();
    expect(() =>
      schemaChangesSchema.parse({ changes: [{ cr: 'X', type: 'T', path: 'P' }] }),
    ).toThrow();
  });
});
