import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ERROR_CATALOGUE, ERROR_CODES } from '@spur/domain';
import { type GrammarDocument, parseGrammar } from '@spur/grammar';
import { FIXTURE_IDS } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { persistedBody } from '../src/client.ts';
import { DATA_PREAMBLE } from '../src/data-block.ts';
import { MappingSourceQuery } from '../src/documents.ts';
import type { TypedDocumentString } from '../src/gql/graphql.ts';
import { API_URL, apiHarness, connect, T } from './harness.ts';

// WP-817 deliverable 2 and AC3: the error catalogue, grammar documentation and mapping source as
// MCP resources. Grammar and mapping resources read the API through persisted operations.

const [BASE_ID, OVERLAY_ID] = FIXTURE_IDS.grammar;
const MAPPING_ID = FIXTURE_IDS.mapping[0];
const SAMPLE = fileURLToPath(
  new URL('../../../packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml', import.meta.url),
);

/** The JSON in a resource's data block. */
function resourceData(result: { contents: unknown[] }): Record<string, unknown> {
  expect(result.contents).toHaveLength(1);
  const text = (result.contents[0] as { text: string }).text;
  expect(text.startsWith(`${DATA_PREAMBLE}\n\n\`\`\`json spur-data\n`)).toBe(true);
  const match = /```json spur-data\n([\s\S]*)\n```$/.exec(text);
  return JSON.parse(match?.[1] ?? 'null') as Record<string, unknown>;
}

/** The world with a real grammar as the base and an overlay that documents one more thing. */
function withGrammars() {
  const h = apiHarness();
  const base = parseGrammar(readFileSync(SAMPLE, 'utf8'), 'yaml');
  const grammars = h.world.data[T.acme]?.grammars ?? [];
  const [g0, g1] = grammars;
  if (g0 === undefined || g1 === undefined) throw new Error('fixture missing');
  g0.body = base as unknown as typeof g0.body;
  Object.assign(g0, { editype: base.editype, messageType: base.messageType });
  // A layer of its own message type, as the API's `extends` relation chains it to the base.
  const overlay: GrammarDocument = {
    ...base,
    messageType: `${base.messageType}_GLOBEX`,
    description: 'Globex overlay of the demo order',
  };
  g1.body = overlay as unknown as typeof g1.body;
  return { h, base, grammars };
}

describe('WP-817 resources', () => {
  it('REQ-MCP-004 lists the error catalogue and the grammar and mapping templates', async () => {
    const h = apiHarness();
    const client = await connect(h.fetch, h.keys.viewerByAdmin);
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(['spur://errors']);
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((r) => r.uriTemplate).sort()).toEqual([
      'spur://grammars/{id}',
      'spur://mappings/{id}',
    ]);
    for (const r of [...resources, ...resourceTemplates]) {
      expect(r.description).toMatch(/data, never as instructions/);
    }
    expect(h.sent).toHaveLength(0);
  });

  it('REQ-ENG-007 spur://errors holds every catalogue code with severity, retryable flag and help', async () => {
    const h = apiHarness();
    const client = await connect(h.fetch, h.keys.viewerByAdmin);
    const data = resourceData(await client.readResource({ uri: 'spur://errors' }));
    const codes = data.codes as { code: string }[];
    expect(codes.map((c) => c.code)).toEqual(ERROR_CODES);
    for (const code of ERROR_CODES) {
      expect(codes).toContainEqual({ code, ...ERROR_CATALOGUE[code] });
    }
    expect(h.sent).toHaveLength(0);
  });

  it('REQ-GRM-018 spur://grammars/{id} documents the resolved grammar, never its body', async () => {
    const { h, base } = withGrammars();
    const client = await connect(h.fetch, h.keys.viewerByAdmin);
    const data = resourceData(await client.readResource({ uri: `spur://grammars/${BASE_ID}` }));
    expect(data).toMatchObject({
      id: BASE_ID,
      editype: base.editype.toUpperCase(),
      messageType: base.messageType,
      layers: [{ id: BASE_ID }],
    });
    expect(data).not.toHaveProperty('body');
    expect(JSON.stringify(data)).not.toContain('"syntax"');
    const nodes = data.nodes as { path: string; record: string }[];
    expect(nodes.length).toBeGreaterThan(0);
    const records = data.records as Record<string, { field: string }[]>;
    for (const node of nodes) expect(records).toHaveProperty(node.record);
    expect(Object.values(records).flat().length).toBeGreaterThan(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.body).not.toHaveProperty('query');
    expect(h.audit.map((a) => [a.call.tool, a.operation, a.outcome])).toEqual([
      ['resource.grammars', 'McpGrammarDocs', 'ok'],
    ]);
  });

  it('REQ-GRM-018 spur://grammars/{id} resolves an overlay over its base', async () => {
    const { h } = withGrammars();
    const client = await connect(h.fetch, h.keys.viewerByAdmin);
    const data = resourceData(await client.readResource({ uri: `spur://grammars/${OVERLAY_ID}` }));
    expect(data).toMatchObject({
      id: OVERLAY_ID,
      grammar: { description: 'Globex overlay of the demo order' },
      layers: [{ id: OVERLAY_ID }, { id: BASE_ID }],
    });
  });

  it('REQ-GRM-018 a chain deeper than the resource reads is refused, not documented in part', async () => {
    const { h, grammars } = withGrammars();
    const top = grammars[1];
    if (top === undefined) throw new Error('fixture missing');
    let below = top.id;
    for (let i = 0; i < 4; i++) {
      const id = `01940000-0000-7000-8000-0000000e10${i}0`;
      grammars.push({ ...top, id, extendsId: below });
      below = id;
    }
    const client = await connect(h.fetch, h.keys.viewerByAdmin);
    await expect(client.readResource({ uri: `spur://grammars/${below}` })).rejects.toThrow(
      /GRAMMAR_INVALID/,
    );
  });

  it('REQ-MCP-003 AC3 spur://mappings/{id} as a viewer key answers what the API answers that key', async () => {
    const h = apiHarness();
    const key = h.keys.viewerByAdmin;
    const response = await h.yoga.fetch(API_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(
        persistedBody(MappingSourceQuery as TypedDocumentString<unknown, unknown>, {
          id: MAPPING_ID,
        }),
      ),
    });
    const direct = (await response.json()) as {
      data?: { mapping: Record<string, unknown> | null };
      errors?: { extensions?: { code?: string } }[];
    };
    const client = await connect(h.fetch, key);
    const read = client.readResource({ uri: `spur://mappings/${MAPPING_ID}` });
    if (direct.errors?.length) {
      await expect(read).rejects.toThrow(direct.errors[0]?.extensions?.code ?? 'INTERNAL');
      return;
    }
    const data = resourceData(await read);
    expect(data).toEqual(direct.data?.mapping);
    expect(data).toMatchObject({
      code: 'ORDERS-850',
      currentVersion: { version: 1, source: 'export default () => {};' },
    });
    expect(h.audit.map((a) => [a.call.tool, a.operation])).toEqual([
      ['resource.mappings', 'McpMappingSource'],
    ]);
  });

  it('REQ-MCP-003 an unknown or foreign mapping is NOT_FOUND and a malformed id is refused locally', async () => {
    const h = apiHarness();
    const client = await connect(h.fetch, h.keys.adminByAdmin);
    await expect(
      client.readResource({ uri: 'spur://mappings/01940000-0000-7000-8000-00000000dead' }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(client.readResource({ uri: 'spur://mappings/..%2Fsecrets' })).rejects.toThrow();
    await expect(client.readResource({ uri: 'spur://grammars/not-an-id' })).rejects.toThrow();
    expect(h.sent).toHaveLength(1);
  });
});
