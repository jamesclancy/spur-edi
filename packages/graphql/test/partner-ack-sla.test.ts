import { describe, expect, it } from 'vitest';
import { FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import { createStubContext } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// CR-032 change 5: for the acknowledgement deadline, null clears it and leaving it out keeps it.
const UPSERT = `mutation ($input: PartnerInput!) {
  upsertPartner(input: $input) {
    partner { id ackSlaMinutes attributes }
    errors { field code message }
  }
}`;
const GLOBEX = I.partner[1] as string; // ackSlaMinutes 120 in the fixtures

describe('partner acknowledgement deadline (CR-032)', () => {
  it('REQ-API-004 WP-317 AC4 null clears the deadline, leaving it out keeps it', async () => {
    const ctx = createStubContext();
    const kept = await run(UPSERT, { input: { id: GLOBEX, code: 'GLOBEX', name: 'G' } }, ctx);
    expect(kept.data?.upsertPartner).toMatchObject({ partner: { ackSlaMinutes: 120 }, errors: [] });

    const cleared = await run(
      UPSERT,
      { input: { id: GLOBEX, code: 'GLOBEX', name: 'G', ackSlaMinutes: null } },
      ctx,
    );
    expect(cleared.data?.upsertPartner).toMatchObject({
      partner: { ackSlaMinutes: null },
      errors: [],
    });
  });

  it('REQ-API-004 WP-317 AC4 a new partner without a deadline has none', async () => {
    for (const input of [
      { code: 'N1', name: 'N' },
      { code: 'N2', name: 'N', ackSlaMinutes: null },
    ]) {
      const result = await run(UPSERT, { input });
      expect(result.data?.upsertPartner.partner.ackSlaMinutes).toBeNull();
    }
  });

  it.each([0, -5])('REQ-API-004 WP-317 AC4 a deadline of %d is a UserError', async (minutes) => {
    const ctx = createStubContext();
    const result = await run(
      UPSERT,
      { input: { id: GLOBEX, code: 'GLOBEX', name: 'G', ackSlaMinutes: minutes } },
      ctx,
    );
    expect(result.errors).toBeUndefined();
    expect(result.data?.upsertPartner).toMatchObject({
      partner: null,
      errors: [{ field: ['input', 'ackSlaMinutes'], code: 'CONFIG_INVALID' }],
    });
    expect(ctx.data.partners.find((p) => p.id === GLOBEX)?.ackSlaMinutes).toBe(120);
  });

  it('REQ-ACK-004 WP-317 AC4 the acknowledges-our-files setting saves with the attributes', async () => {
    const attributes = { acknowledgesOurFiles: true };
    const result = await run(UPSERT, {
      input: { id: GLOBEX, code: 'GLOBEX', name: 'G', attributes },
    });
    expect(result.data?.upsertPartner.partner.attributes).toEqual(attributes);
    const bad = await run(UPSERT, {
      input: { id: GLOBEX, code: 'GLOBEX', name: 'G', attributes: { acknowledgesOurFiles: 'y' } },
    });
    expect(bad.data?.upsertPartner.errors[0].field).toEqual([
      'input',
      'attributes',
      'acknowledgesOurFiles',
    ]);
  });
});
