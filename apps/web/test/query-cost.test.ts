import { readFileSync } from 'node:fs';
import { createLimitsRule } from '@spur/graphql';
import { buildSchema, Kind, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';

// Written by `pnpm --filter @spur/web codegen`, which turbo runs before test and build.
const manifest = JSON.parse(
  readFileSync(new URL('../src/gql/persisted-documents.json', import.meta.url), 'utf8'),
) as Record<string, string>;
const schema = buildSchema(
  readFileSync(new URL('../../api/schema.graphql', import.meta.url), 'utf8'),
);

/** Every console operation by name, with the errors the API's default limits rule reports. */
const limitErrors = new Map(
  Object.values(manifest).flatMap((text) => {
    const doc = parse(text);
    const name = doc.definitions.find((d) => d.kind === Kind.OPERATION_DEFINITION)?.name?.value;
    const errors = validate(schema, doc, [createLimitsRule()]).map((e) => e.message);
    return name ? [[name, errors] as const] : [];
  }),
);

/**
 * Operations still over the default limit, each with its follow-up. An entry fails the test once
 * its operation fits, so it is removed when it is fixed.
 */
const KNOWN_OVER: Record<string, string> = {};

describe('REQ-API-007 console operations fit the default depth and cost limits', () => {
  it.each(['ConfigPartners', 'ConfigPartnerGroups', 'ConfigMemberPicker'])(
    'REQ-API-007 Q-179 Q-193 WP-530 AC7 the Partners screen operation %s is within the limits',
    (name) => {
      expect(limitErrors.get(name)).toEqual([]);
    },
  );

  it.each(['RoutingOptions', 'RoutingPartners'])(
    'REQ-API-007 Q-193 the route and rule form choices operation %s is within the limits',
    (name) => {
      expect(limitErrors.get(name)).toEqual([]);
    },
  );

  it('REQ-API-007 every other console operation is within the limits', () => {
    expect(limitErrors.size).toBeGreaterThan(0);
    const over = [...limitErrors].filter(([, errors]) => errors.length > 0).map(([name]) => name);
    expect(over.sort()).toEqual(Object.keys(KNOWN_OVER).sort());
  });
});
