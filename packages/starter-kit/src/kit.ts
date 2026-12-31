import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUNDLE_FILES, type BundleContent, type BundleEntityType, SpurError } from '@spur/domain';
import { canonicalJson, type GrammarDocument, parseGrammar, sha256Hex } from '@spur/grammar';
import { SDK_VERSION } from '@spur/script-runtime';
import { z } from 'zod';

// The starter kit's sources (WP-909): one file per entity type under kit/, in the shape a config
// bundle holds them. Mappings and grammars are the exception, as their bodies would not be
// readable inside JSON: kit/mappings.json names a `spur mapping test` folder per mapping (script,
// `from` and `to`, test cases), and kit/grammars.json names the invented sample grammar of
// @spur/grammar-packs each grammar is read from, under the kit's own message type.

/** The kit sources. */
export const KIT_DIR = fileURLToPath(new URL('../kit/', import.meta.url));

/** The folder the kit's `localdir` channels live under; change it after the import. */
export const DEFAULT_FOLDER_ROOT = '/tmp/spur-starter-kit';

/** Entity types written as they are, from kit/<bundle file name>. */
const PLAIN_TYPES = [
  'partners',
  'partnerGroups',
  'envelopeProfiles',
  'channels',
  'routes',
  'rules',
  'codeLists',
] as const satisfies readonly BundleEntityType[];

const entitiesSchema = z.array(z.looseObject({ code: z.string().min(1) }));
type Entity = z.infer<typeof entitiesSchema>[number];

const messageRef = z.strictObject({ editype: z.string().min(1), messageType: z.string().min(1) });
const mappingFolderSchema = z.strictObject({ from: messageRef, to: messageRef });
const mappingListSchema = z.array(
  z.strictObject({ code: z.string().min(1), name: z.string().min(1), folder: z.string().min(1) }),
);
const grammarListSchema = z.array(
  z.strictObject({ sample: z.string().min(1), messageType: z.string().min(1) }),
);

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

/** One test case of a mapping folder (Q-227 layout); every kit case has a ctx.json. */
export interface KitTestCase {
  name: string;
  input: Uint8Array;
  expected: Uint8Array;
  ctxFixture: unknown;
}

/** One mapping of the kit, read from its folder. */
export interface KitMapping {
  code: string;
  name: string;
  folder: string;
  source: string;
  from: { editype: string; messageType: string };
  to: { editype: string; messageType: string };
  cases: KitTestCase[];
}

/** The kit's mappings, in kit/mappings.json order, each with its cases sorted by name. */
export function kitMappings(): KitMapping[] {
  return mappingListSchema.parse(readJson(join(KIT_DIR, 'mappings.json'))).map((m) => {
    const dir = join(KIT_DIR, 'mappings', m.folder);
    const ref = mappingFolderSchema.parse(readJson(join(dir, 'mapping.json')));
    const casesDir = join(dir, 'cases');
    // SPEC-Q-1182: a mapping to X12 has no test case, as the test bench cannot compare its output.
    const cases = (existsSync(casesDir) ? readdirSync(casesDir) : [])
      .sort()
      .map((name): KitTestCase => {
        const files = readdirSync(join(casesDir, name));
        const pick = (prefix: string): Uint8Array => {
          const file = files.find((f) => f.startsWith(`${prefix}.`));
          if (file === undefined)
            throw new SpurError(
              'CONFIG_INVALID',
              `kit mapping ${m.code} case ${name} has no ${prefix}`,
            );
          return readFileSync(join(casesDir, name, file));
        };
        return {
          name,
          input: pick('input'),
          expected: pick('expected'),
          ctxFixture: readJson(join(casesDir, name, 'ctx.json')),
        };
      });
    return { ...m, ...ref, source: readFileSync(join(dir, 'mapping.ts'), 'utf8'), cases };
  });
}

/** The kit's grammars: each sample document under the kit's message type. */
export function kitGrammars(): GrammarDocument[] {
  return grammarListSchema.parse(readJson(join(KIT_DIR, 'grammars.json'))).map((g) => {
    const path = fileURLToPath(import.meta.resolve(`@spur/grammar-packs/samples/${g.sample}`));
    const doc = parseGrammar(
      readFileSync(path, 'utf8'),
      g.sample.endsWith('.json') ? 'json' : 'yaml',
    );
    // As the API stores a grammar body: the row's message type wins (storedBody).
    return { ...doc, messageType: g.messageType };
  });
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
// Codes are unique per entity type, so two never compare equal.
const byCode = (a: Entity, b: Entity) => (a.code < b.code ? -1 : 1);

function mappingEntity(m: KitMapping): Entity {
  return {
    code: m.code,
    name: m.name,
    fromEditype: m.from.editype,
    fromMessageType: m.from.messageType,
    toEditype: m.to.editype,
    toMessageType: m.to.messageType,
    currentVersion: 1,
    // The import compiles every version from its source (WP-538), so no script is shipped.
    versions: [
      {
        version: 1,
        source: m.source,
        compiledJs: null,
        sourceMap: null,
        sdkVersion: SDK_VERSION,
        sourceHash: sha256(m.source),
        notes: 'Starter kit',
      },
    ],
    testCases: m.cases.map((c) => ({
      name: c.name,
      ctxFixture: c.ctxFixture,
      input: base64(c.input),
      expected: base64(c.expected),
    })),
  };
}

function grammarEntity(doc: GrammarDocument): Entity {
  return {
    code: `${doc.editype}/${doc.messageType}/${doc.version}`,
    editype: doc.editype,
    messageType: doc.messageType,
    version: doc.version,
    status: 'published',
    extends: null,
    body: doc,
    checksum: sha256Hex(canonicalJson(doc)),
  };
}

/** A channel with its folder moved from DEFAULT_FOLDER_ROOT to `root`; every kit channel has one. */
function withFolderRoot(channel: Entity, root: string): Entity {
  const settings = channel.settings as { folder: string };
  return {
    ...channel,
    settings: { ...settings, folder: settings.folder.replace(DEFAULT_FOLDER_ROOT, root) },
  };
}

export interface KitOptions {
  /** Absolute folder the `localdir` channels live under instead of DEFAULT_FOLDER_ROOT. */
  folderRoot?: string;
}

/** The kit as bundle content: every entity type's records, each list sorted by code. */
export function kitContent(options: KitOptions = {}): BundleContent {
  const content = {} as Record<BundleEntityType, Entity[]>;
  for (const type of PLAIN_TYPES) {
    content[type] = entitiesSchema.parse(readJson(join(KIT_DIR, BUNDLE_FILES[type])));
  }
  const root = options.folderRoot;
  if (root !== undefined) content.channels = content.channels.map((c) => withFolderRoot(c, root));
  content.grammars = kitGrammars().map(grammarEntity);
  content.mappings = kitMappings().map(mappingEntity);
  for (const type of Object.keys(content) as BundleEntityType[]) content[type].sort(byCode);
  return content;
}
