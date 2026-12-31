import { createHash } from 'node:crypto';
import { createChannelSettingsRegistry } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type ChannelRegistry,
  createChannelRegistry,
  registerAs2Channel,
  registerDatabaseChannel,
  registerFtpChannels,
  registerHttpChannels,
  registerLocaldirChannel,
  registerMailChannels,
  registerS3Channel,
  registerSftpChannel,
} from '../src/index.ts';
import { OFF } from './helpers.ts';

// WP-902: every field of every channel settings schema carries a description (REQ-WEB-009), and
// adding them changed no validation (REQ-CON-003).

const unused = (): never => {
  throw new Error('never runs in a settings test');
};

/** Every channel type packages/channels provides, as apps/web/scripts/form-registry.ts does. */
function allChannels(): ChannelRegistry {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerHttpChannels(registry, { clock: { now: () => new Date(0) }, ...OFF });
  registerLocaldirChannel(registry);
  registerS3Channel(registry, { clientFactory: unused });
  registerSftpChannel(registry, OFF);
  registerFtpChannels(registry, OFF);
  registerDatabaseChannel(registry, OFF);
  registerAs2Channel(registry, { transport: unused as never, resolveObjectKey: unused });
  registerMailChannels(registry, {
    ...OFF,
    imap: { connect: unused },
    pop3: { connect: unused },
    sesIn: { inbox: { bucket: 'unused', region: 'unused', clientFactory: unused } },
  });
  return registry;
}

type Json = { [key: string]: unknown };

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The JSON Schema of the settings' input, as the console form reads it. */
function inputJsonSchema(schema: z.ZodType): Json {
  const { $schema: _, ...json } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return json as Json;
}

/** Dotted paths of the fields under `node` that have no non-empty description. */
function undescribedFields(node: unknown, path = ''): string[] {
  if (!isObject(node)) return [];
  const missing: string[] = [];
  for (const [name, field] of Object.entries(isObject(node.properties) ? node.properties : {})) {
    const at = path === '' ? name : `${path}.${name}`;
    const description = isObject(field) ? field.description : undefined;
    if (typeof description !== 'string' || description.trim() === '') missing.push(at);
    missing.push(...undescribedFields(field, at));
  }
  if (node.items !== undefined) missing.push(...undescribedFields(node.items, `${path}[]`));
  if (node.additionalProperties !== undefined) {
    missing.push(...undescribedFields(node.additionalProperties, `${path}{}`));
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const options = node[key];
    if (Array.isArray(options)) {
      options.forEach((option) => {
        missing.push(...undescribedFields(option, path));
      });
    }
  }
  return missing;
}

/** The schema with every description removed, keys sorted. */
function withoutDescriptions(node: unknown, parentKey = ''): unknown {
  if (Array.isArray(node)) return node.map((item) => withoutDescriptions(item));
  if (!isObject(node)) return node;
  const entries = Object.entries(node)
    // In `properties` a key is a field name, so a field called `description` stays.
    .filter(
      ([key, value]) =>
        parentKey === 'properties' || key !== 'description' || typeof value !== 'string',
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => [key, withoutDescriptions(value, key)]);
  return Object.fromEntries(entries);
}

const validationHash = (json: Json): string =>
  createHash('sha256')
    .update(JSON.stringify(withoutDescriptions(json)))
    .digest('hex');

const registry = allChannels();
const forms = registry
  .types()
  .flatMap(({ type, directions }) =>
    directions.map((direction) => ({ key: `${type}/${direction}`, type, direction })),
  );
const settingsJson = (type: string, direction: 'in' | 'out') =>
  inputJsonSchema(registry.get(type, direction).settings);

/**
 * SHA-256 of each settings JSON Schema with descriptions removed, taken on main before WP-902
 * added any description. A change here is a change in validation, which WP-902 must not make.
 */
const BEFORE_WP_902: Record<string, string> = {
  'as2/in': '063bd8329afc4caedb97c70b2a0dbdf49d912e561cf5e28e779072a68fb1aa99',
  'as2/out': '00526174768367c70640403205a60f301d49822537377af3ef36ae669476dc5f',
  'database/in': '963071425027f4ec6b717f1e174426529e0cd5566e867801ddf3a0addcf30555',
  'database/out': '7c4da85a2b2a4d9f60d54d5fecce6b34799f8ee8e5c75f63245ffac2c48cc8e2',
  'ftp/in': '030ebc28e0747bc4f96ab3e4074b806dbd5c05a6891535a54010aa51b15685f9',
  'ftp/out': '64a41e30f08637f2a4a32d98202da1c6f05c482b70b5611d095025f16a15a307',
  'ftps/in': 'c282aeac1f92d0026bb68f5ef138aa5d5ee438689214c8afb68bc4d6adf2db8b',
  'ftps/out': '4004291de8de5b5e5b8f9535e449a57bfe3001b888a5c59d1958c5a79af98882',
  'http-in/in': '608469f92f7924b6a5b336aedd59d1aa8352a82543d281c3e43203a386600f18',
  'http-out/out': '1c7532a548ed15b74c3975ffdae81edb69d0eba1e66e700c2ee3bbc8c661d30b',
  'imap/in': '50700820c2feea57fe6a49e4a32c42a6031c5d7d68d1ff006f9263c18e9dbe15',
  'localdir/in': 'c98ccb1a084740b2144f6c2b3f5b476dd341efaae7c13adaeddb8d431f83ca42',
  'localdir/out': '76794c61b9a8a1f07d7e86c1d6eb9a7988848d84994164b2095248264bd903b6',
  'pop3/in': '4dd86d2c0d2392b0e57db3a30ee87b45baa7a716c7bc1e2152e23fcfe6b1a9e5',
  's3/in': '46b6663bff471c3464b46e25c2d8fa3f9ba24de963330c28d9981b69888ab744',
  's3/out': '886c4867c6e2a57ebecfa1a7512461330d3359ef5022e90fc04c246040cca274',
  'ses-in/in': '52724c637f9f878bef42b9f3bdb868097c1eff40c0caa242905a6561ef9f6323',
  'sftp/in': 'd400c833f53cfeb6d537b86e0e17f62f0f16b0276fb01fc659b6653b92cbc6e4',
  'sftp/out': 'f2cab2adee3f89774325214124baec605e59b1496af54f5fb3af649d51b7297d',
  'smtp/out': '05548e41d60dcfeda066ecfa0205357f807466f91721d2a87f2f95536f1158f1',
};

describe('channel settings descriptions (WP-902)', () => {
  it('WP-902 AC1 REQ-WEB-009 covers every registered type and direction', () => {
    expect(forms.map((f) => f.key)).toEqual(Object.keys(BEFORE_WP_902));
  });

  it.each(forms)('WP-902 AC1 REQ-WEB-009 every field of $key has a description', (form) => {
    expect(undescribedFields(settingsJson(form.type, form.direction))).toEqual([]);
  });

  it.each(registry.types())(
    'WP-902 AC1 REQ-CH-004 every secret field of $type has a description',
    ({ type }) => {
      const undescribed = registry
        .secretFields(type)
        .filter((f) => (f.description ?? '').trim() === '')
        .map((f) => f.name);
      expect(undescribed).toEqual([]);
    },
  );

  it.each(forms)(
    'WP-902 AC2 REQ-CON-003 $key validates as before once descriptions are removed',
    (form) => {
      expect(validationHash(settingsJson(form.type, form.direction))).toBe(BEFORE_WP_902[form.key]);
    },
  );

  it('WP-902 AC1 the walker reports fields without a description, nested and in unions', () => {
    const json = {
      properties: {
        a: { description: 'A', properties: { b: { type: 'string' } } },
        c: { description: ' ', items: { properties: { d: { description: 'D' } } } },
        e: { description: 'E', oneOf: [{ properties: { f: {} } }] },
      },
    };
    expect(undescribedFields(json)).toEqual(['a.b', 'c', 'e.f']);
  });

  it('WP-902 AC2 the description stripper keeps a field named description', () => {
    const json = { description: 'x', properties: { description: { type: 'string' } } };
    expect(withoutDescriptions(json)).toEqual({ properties: { description: { type: 'string' } } });
  });

  it.each(forms)('WP-902 AC3 durations and sizes of $key state their unit', (form) => {
    const units: [RegExp, RegExp][] = [
      [/Ms$/, /milliseconds/i],
      [/Seconds$/, /seconds/i],
      [/Days$/, /days/i],
      [/Bytes$/, /bytes/i],
    ];
    const properties = settingsJson(form.type, form.direction).properties as Record<string, Json>;
    for (const [name, field] of Object.entries(properties)) {
      for (const [suffix, unit] of units) {
        if (suffix.test(name)) expect(field.description, name).toMatch(unit);
      }
    }
  });

  it('WP-902 AC3 REQ-CH-001 to REQ-CH-003 descriptions name the spec behaviour', () => {
    const sftp = settingsJson('sftp', 'in').properties as Record<string, Json>;
    expect(sftp.duplicatePolicy?.description).toMatch(/duplicate window/);
    expect(sftp.duplicatePolicy?.description).toMatch(/DUPLICATE_FILE/);
    expect(sftp.duplicateWindowDays?.description).toMatch(/Default 30/);
    expect(sftp.postAction?.description).toMatch(/delete.*move.*leave/);
    expect(sftp.maxFilesPerPoll?.description).toMatch(/files/);
    const out = settingsJson('sftp', 'out').properties as Record<string, Json>;
    expect(out.filenameHook?.description).toMatch(/filename template/);
    expect(out.supportsRename?.description).toMatch(/temporary name/);
    const smtp = settingsJson('smtp', 'out').properties as Record<string, Json>;
    expect(smtp.subject?.description).toMatch(/\{partner\}/);
  });
});
