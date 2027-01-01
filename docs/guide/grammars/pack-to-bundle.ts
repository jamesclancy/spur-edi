import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';

// Usage: node pack-to-bundle.ts <pack folder> <message type> <bundle.zip>
// Writes a config bundle holding one grammar of a generated UN/EDIFACT directory pack, as a draft,
// and the code lists its fields name. The bundle is of scope `selected`: importing it creates or
// updates these items and never deletes anything. It uses Node.js built-in modules only.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The entity files of a bundle, in archive order. */
const FILES = {
  partners: 'partners.json',
  partnerGroups: 'partner-groups.json',
  envelopeProfiles: 'envelope-profiles.json',
  channels: 'channels.json',
  routes: 'routes.json',
  rules: 'rules.json',
  grammars: 'grammars.json',
  mappings: 'mappings.json',
  codeLists: 'code-lists.json',
};

/** JSON with keys sorted at every level: two-space indent for bundle files, compact for checksums. */
function sortedJson(value: Json, indent?: number): string {
  const sort = (v: Json): Json => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === 'object') {
      const keys = Object.keys(v).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return Object.fromEntries(keys.map((k) => [k, sort(v[k] as Json)]));
    }
    return v;
  };
  return JSON.stringify(sort(value), null, indent);
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Every code list the fields under `value` name in `codes`. */
function codesOf(value: Json, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) codesOf(v, found);
  else if (value !== null && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (key === 'codes' && typeof v === 'string') found.add(v);
      else codesOf(v, found);
    }
  }
  return found;
}

/** A zip archive of stored (uncompressed) files. */
function zip(files: [string, Buffer][]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // file names are UTF-8
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes, data);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const [pack, messageType, out] = process.argv.slice(2);
if (pack === undefined || messageType === undefined || out === undefined) {
  console.error('Usage: node pack-to-bundle.ts <pack folder> <message type> <bundle.zip>');
  process.exit(2);
}
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Json;
const grammar = readJson(join(pack, `${messageType}.json`)) as { [key: string]: Json };
if (grammar.editype !== 'edifact' || grammar.messageType !== messageType) {
  console.error(`${messageType}.json is not the EDIFACT grammar ${messageType}`);
  process.exit(1);
}

const content: Record<keyof typeof FILES, Json[]> = {
  partners: [],
  partnerGroups: [],
  envelopeProfiles: [],
  channels: [],
  routes: [],
  rules: [],
  grammars: [
    {
      code: `edifact/${messageType}/${grammar.version}`,
      editype: 'edifact',
      messageType,
      version: grammar.version as number,
      status: 'draft',
      extends: null,
      body: grammar,
      checksum: sha256(sortedJson(grammar)),
    },
  ],
  mappings: [],
  // A list the pack does not hold, such as one of a shared pack, is left out.
  codeLists: [...codesOf(grammar.records ?? null)]
    .sort()
    .filter((code) => existsSync(join(pack, 'codes', `${code}.json`)))
    .map((code) => {
      const list = readJson(join(pack, 'codes', `${code}.json`)) as {
        name: string;
        columns: string[];
        entries: Record<string, Json>;
      };
      const entries = Object.entries(list.entries).map(([key, values]) => ({ key, values }));
      return { code, name: list.name, columns: list.columns, entries };
    }),
};

const files: [string, Buffer][] = [];
const counts: Record<string, number> = {};
const sums: Record<string, string> = {};
for (const [type, name] of Object.entries(FILES) as [keyof typeof FILES, string][]) {
  const data = Buffer.from(`${sortedJson(content[type], 2)}\n`, 'utf8');
  files.push([name, data]);
  counts[type] = content[type].length;
  sums[name] = sha256(data);
}
// A bundle id and export time fixed by the content, so the same pack gives the same bytes.
const digest = sha256(files.map(([name, data]) => `${name}:${sha256(data)}`).join('\n'));
const bundleId = [
  digest.slice(0, 8),
  digest.slice(8, 12),
  `5${digest.slice(13, 16)}`,
  `8${digest.slice(17, 20)}`,
  digest.slice(20, 32),
].join('-');
const manifest = {
  formatVersion: 1,
  bundleId,
  sourceTenant: 'edifact-pack',
  sourceEnv: 'local',
  exportedAt: '2000-01-01T00:00:00.000Z',
  scope: 'selected',
  counts,
  files: sums,
};
files.push(['manifest.json', Buffer.from(`${sortedJson(manifest, 2)}\n`, 'utf8')]);
writeFileSync(out, zip(files));
console.log(
  `wrote ${out}: grammar edifact/${messageType}/${grammar.version} (draft), ` +
    `${content.codeLists.length} code lists`,
);
