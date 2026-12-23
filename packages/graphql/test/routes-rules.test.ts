import { describe, expect, it } from 'vitest';
import { createContext } from '../src/context.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import { createMockSources } from '../src/sources/mock.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-502b: the route and rule resolvers read and write through `ctx.sources`; the mock sources
// keep `pnpm api:mock` working with the same payloads and user errors as the Postgres ones.

const ROUTE = `mutation ($input: RouteInput!) {
  upsertRoute(input: $input) {
    route { id code active settings inbound { editype channel { id } } outbound { testIndicator } }
    errors { field code }
  }
}`;
const RULE = `mutation ($input: TranslationRuleInput!) {
  upsertTranslationRule(input: $input) {
    translationRule { id alt priority active fromPartner { id } pinnedVersion { id } }
    errors { field code message }
  }
}`;

const routeInput = (over = {}) => ({
  code: 'NEW',
  name: 'New route',
  mode: 'PASSTHROUGH',
  inbound: [{ channelId: I.channel[0], unknownPartnerPolicy: 'ERROR', seq: 0 }],
  outbound: [
    { channelId: I.channel[2], testIndicator: true, mergePolicy: { kind: 'none' }, seq: 0 },
  ],
  ...over,
});

describe('WP-502b routes over the mock source', () => {
  it('AC1 creates, reads back and updates a route; left-out fields keep their values', async () => {
    const ctx = createStubContext();
    const created = await run(ROUTE, { input: routeInput({ active: false }) }, ctx);
    const route = created.data?.upsertRoute.route;
    expect(route).toMatchObject({
      code: 'NEW',
      active: false,
      settings: {},
      inbound: [{ editype: null, channel: { id: I.channel[0] } }],
      outbound: [{ testIndicator: true }],
    });
    const updated = await run(
      ROUTE,
      { input: routeInput({ id: route.id, code: 'RENAMED', outbound: [] }) },
      ctx,
    );
    expect(updated.data?.upsertRoute.route).toMatchObject({
      id: route.id,
      code: 'RENAMED',
      active: false,
      outbound: [],
    });
    const listed = await run('{ routes { id code } }', {}, ctx);
    expect(listed.data?.routes).toContainEqual({ id: route.id, code: 'RENAMED' });
  });

  it('AC4 an unknown route or channel id is a NOT_FOUND UserError with its field path', async () => {
    const unknown = '01940000-0000-7000-8000-00000000dead';
    const noRoute = await run(ROUTE, { input: routeInput({ id: unknown }) });
    expect(noRoute.data?.upsertRoute.errors).toEqual([
      { field: ['input', 'id'], code: 'NOT_FOUND' },
    ]);
    const noChannel = await run(ROUTE, {
      input: routeInput({
        outbound: [{ channelId: unknown, mergePolicy: { kind: 'none' }, seq: 0 }],
      }),
    });
    expect(noChannel.data?.upsertRoute).toEqual({
      route: null,
      errors: [{ field: ['input', 'outbound', '0', 'channelId'], code: 'NOT_FOUND' }],
    });
    const empty = await run(ROUTE, { input: routeInput({ code: ' ' }) });
    expect(empty.data?.upsertRoute.errors).toEqual([
      { field: ['input', 'code'], code: 'CONFIG_INVALID' },
    ]);
  });
});

describe('WP-502b translation rules over the mock source', () => {
  it('AC1 creates and updates a rule; left-out fields keep their values, null clears', async () => {
    const ctx = createStubContext();
    const input = {
      fromEditype: 'X12',
      fromMessageType: '850',
      alt: 'v2',
      priority: 5,
      fromPartnerId: I.partner[0],
      mappingId: I.mapping[0],
    };
    const created = await run(RULE, { input }, ctx);
    const rule = created.data?.upsertTranslationRule.translationRule;
    expect(rule).toMatchObject({ alt: 'v2', priority: 5, active: true });
    const updated = await run(
      RULE,
      {
        input: {
          id: rule.id,
          fromEditype: 'X12',
          fromMessageType: '850',
          fromPartnerId: null,
          mappingId: I.mapping[0],
        },
      },
      ctx,
    );
    expect(updated.data?.upsertTranslationRule).toEqual({
      translationRule: { ...rule, fromPartner: null },
      errors: [],
    });
  });

  it('AC4 an unknown rule or mapping id is a NOT_FOUND UserError', async () => {
    const unknown = '01940000-0000-7000-8000-00000000dead';
    const base = { fromEditype: 'X12', fromMessageType: '850', mappingId: I.mapping[0] };
    const noRule = await run(RULE, { input: { ...base, id: unknown } });
    expect(noRule.data?.upsertTranslationRule.errors).toMatchObject([
      { field: ['input', 'id'], code: 'NOT_FOUND' },
    ]);
    const noMapping = await run(RULE, { input: { ...base, mappingId: unknown } });
    expect(noMapping.data?.upsertTranslationRule.errors).toMatchObject([
      { field: ['input', 'mappingId'], code: 'NOT_FOUND' },
    ]);
  });

  it('AC8 resolveTranslation and translationRules read through the source', async () => {
    const result = await run(
      `query ($p: ID) {
        resolveTranslation(input: { fromEditype: EDIFACT, fromMessageType: "ORDERS", fromPartnerId: $p, toPartnerId: $p }) {
          rule { id } score candidates { rule { id } score } errorCode
        }
        all: translationRules { id }
      }`,
      { p: I.partner[1] },
    );
    expect(result.errors).toBeUndefined();
    expect(result.data?.resolveTranslation).toEqual({
      rule: { id: I.rule[1] },
      score: 8,
      candidates: [
        { rule: { id: I.rule[1] }, score: 8 },
        { rule: { id: I.rule[0] }, score: 0 },
      ],
      errorCode: null,
    });
    expect(result.data?.all).toHaveLength(2);
  });
});

describe('WP-502b bundle import ties (Q-262)', () => {
  const tie = { invalid: 'Translation rules a and b would tie', code: 'AMBIGUOUS_TRANSLATION' };
  const KEY = `t/${I.tenant[0]}/uploads/config_bundle/01940000-0000-7000-8000-00000000c0de`;
  const tieContext = () => {
    const world = createMockWorld();
    const principal = { ...STUB_PRINCIPAL };
    const clock = fixedClock();
    const sources = createMockSources(world, principal.tenantId, clock, principal.userId);
    sources.bundles = {
      ...sources.bundles,
      previewImport: async () => tie,
      applyImport: async () => tie,
    };
    return createContext({ principal, clock, sources, world });
  };

  it('AC7a the preview names the tie as BAD_USER_INPUT with reason AMBIGUOUS_TRANSLATION', async () => {
    const result = await run(
      `mutation ($k: String!) { previewConfigImport(uploadKey: $k) { diffHash } }`,
      { k: KEY },
      tieContext(),
    );
    expect(result.errors?.[0]?.message).toBe(tie.invalid);
    expect(result.errors?.[0]?.extensions).toMatchObject({
      code: 'BAD_USER_INPUT',
      reason: 'AMBIGUOUS_TRANSLATION',
    });
  });

  it('AC7a the apply returns an AMBIGUOUS_TRANSLATION UserError on uploadKey', async () => {
    const result = await run(
      `mutation ($k: String!) { applyConfigImport(uploadKey: $k, expectedDiffHash: "h") { run { id } errors { field code message } } }`,
      { k: KEY },
      tieContext(),
    );
    expect(result.data?.applyConfigImport).toEqual({
      run: null,
      errors: [{ field: ['uploadKey'], code: 'AMBIGUOUS_TRANSLATION', message: tie.invalid }],
    });
  });
});
