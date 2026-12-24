import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assembleConfig, type ConfigRows } from '@spur/config-compiler';
import {
  DEMO_IDS,
  type DemoGrammar,
  type DemoRouteInput,
  demoRouteRows,
  tenantSeed,
} from '@spur/db';
import { SpurError } from '@spur/domain';
import { parseGrammar } from '@spur/grammar';
import type { Clock, CompiledConfig } from '@spur/ports';
import { compileMapping } from '@spur/script-runtime';

/** The demo folders under a root; `pnpm dev` uses `.data/demo` in the checkout. */
export function demoFolders(root: string): { inbound: string; outbound: string } {
  return { inbound: resolve(root, 'inbound'), outbound: resolve(root, 'outbound') };
}

// The section 10 example, as WP-207 keeps it in packages/test-fixtures. Read from the checkout:
// the dev seed runs only there.
const MAPPING = new URL(
  '../../../../packages/test-fixtures/mappings/samples/edifact-orders-to-json/mapping.ts',
  import.meta.url,
);

async function packGrammar(path: string): Promise<DemoGrammar> {
  const text = await readFile(
    new URL(import.meta.resolve(`@spur/grammar-packs/samples/${path}`)),
    'utf8',
  );
  const doc = parseGrammar(text, path.endsWith('.json') ? 'json' : 'yaml');
  return {
    editype: doc.editype,
    messageType: doc.messageType,
    version: doc.version,
    body: doc as unknown as Record<string, unknown>,
  };
}

/** The input of `seedDemoRoute`: the sample grammars and the section 10 mapping, compiled. */
export async function demoRouteInput(root: string): Promise<DemoRouteInput> {
  const source = await readFile(MAPPING, 'utf8');
  const compiled = await compileMapping({ entry: { path: 'mapping.ts', source } });
  if (!compiled.ok) {
    throw new SpurError('CONFIG_INVALID', 'The demo mapping does not compile', {
      details: { diagnostics: compiled.diagnostics.length },
    });
  }
  const folders = demoFolders(root);
  return {
    inboundFolder: folders.inbound,
    outboundFolder: folders.outbound,
    grammars: {
      orders: await packGrammar('edifact/ORDERS_D96A.sample.yaml'),
      order: await packGrammar('json/acme_order_v1.sample.json'),
    },
    mapping: {
      source,
      compiledJs: compiled.compiledJs,
      sourceMap: compiled.sourceMap,
      sdkVersion: compiled.sdkVersion,
      sourceHash: compiled.sourceHash,
    },
  };
}

/**
 * The snapshot the dev seed produces for tenant acme, compiled from the seed rows without a
 * database: for tests, and for runs on memory adapters that have no PostgreSQL.
 */
export function demoConfig(input: DemoRouteInput, clock: Clock): CompiledConfig {
  const seed = tenantSeed('acme');
  const demo = demoRouteRows(input);
  // The seed rows set every column, so their insert types are complete rows.
  const rows: ConfigRows = {
    partners: seed.partners as ConfigRows['partners'],
    identifiers: seed.identifiers as ConfigRows['identifiers'],
    groups: [seed.group] as ConfigRows['groups'],
    groupMembers: seed.groupMembers as ConfigRows['groupMembers'],
    envelopeProfiles: [],
    grammars: demo.grammars,
    mappings: [demo.mapping],
    publishedVersions: [demo.mappingVersion],
    rules: [demo.rule],
    codeLists: demo.codeLists,
    codeListEntries: demo.codeListEntries,
    channels: demo.channels,
    routes: [demo.route],
    inbound: [demo.inbound],
    outbound: [demo.outbound],
  };
  return assembleConfig(DEMO_IDS.tenant, rows, clock);
}
