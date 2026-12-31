import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { readBundleArchive } from '@spur/domain';
import { z } from 'zod';
import { misplacedTwinTokens, TOKENS } from './bindings.ts';
import { parseIgnore } from './compare/ignore.ts';
import { UsageError } from './errors.ts';
import { faultProblems, faultSteps } from './faults.ts';
import { CAPTURE_IN_TEXT, type Manifest2, manifest2Schema } from './format2.ts';
import { isInside } from './paths.ts';
import {
  ACK_STATES,
  artifactEntry,
  count,
  errorEntry,
  extraOutboundSchema,
  FORMAT1_SETS,
  head,
  inboundSchema,
  matchSchema,
  NAME,
  outboundEntry,
  SETS,
  type SetId,
} from './schema.ts';

export type { Manifest2 } from './format2.ts';
export { isPlainFileName, type Match, matchSchema, SETS, type SetId } from './schema.ts';
export { UsageError };

/** `scenario.json`, format 1 (specs/holdout-format.md "Manifest"). Unknown fields are rejected. */
export const manifest1Schema = z.strictObject({
  format: z.literal(1),
  ...head,
  // CR-093: set E is format 2 only.
  set: z.enum(FORMAT1_SETS),
  inbound: inboundSchema,
  expect: z
    .strictObject({
      outbound: z.array(z.strictObject(outboundEntry)).optional(),
      extraOutbound: extraOutboundSchema.optional(),
      artifacts: z.array(z.strictObject(artifactEntry)).optional(),
      acks: z
        .array(z.strictObject({ match: matchSchema, count, ackState: z.enum(ACK_STATES) }))
        .optional(),
      errors: z.array(z.strictObject(errorEntry)).optional(),
    })
    .default({}),
});
export type Manifest1 = z.infer<typeof manifest1Schema>;

/**
 * `scenario.json` in format 1 or 2 (CR-037 section 1). Format 1 keeps its meaning and its strict
 * fields, so a format 1 manifest with a format 2 field is rejected as an unknown field.
 */
export const manifestSchema = z.discriminatedUnion('format', [manifest1Schema, manifest2Schema]);
export type Manifest = Manifest1 | Manifest2;

/** A loaded scenario: manifest plus the absolute paths it names, all inside its folder. */
export interface Scenario {
  name: string;
  set: SetId;
  critical: boolean;
  folder: string;
  manifest: Manifest;
}

/** The absolute path of `rel` inside `folder`; a UsageError when it leaves the folder. */
export function insideFolder(folder: string, rel: string, scenario: string): string {
  const bad = () =>
    new UsageError(`Scenario ${scenario}: a manifest path leaves the scenario folder`);
  if (isAbsolute(rel) || rel.includes('\0')) throw bad();
  const full = resolve(folder, rel);
  if (!isInside(folder, full)) throw bad();
  return full;
}

async function checkReal(folder: string, full: string, scenario: string): Promise<void> {
  // A symbolic link may point out of the folder too.
  let real: string;
  try {
    real = await realpath(full);
  } catch {
    throw new UsageError(`Scenario ${scenario}: a file the manifest names is missing`);
  }
  if (!isInside(await realpath(folder), real)) {
    throw new UsageError(`Scenario ${scenario}: a manifest path leaves the scenario folder`);
  }
}

/** Every path the manifest names, as given. */
function manifestPaths(m: Manifest): string[] {
  const paths = [
    m.bundle,
    ...(m.inbound ?? []).map((i) => i.file),
    ...(m.expect.outbound ?? []).map((o) => o.file),
  ];
  if (m.format === 2) {
    for (const step of m.steps ?? []) {
      if (step.do === 'drop') paths.push(step.file);
      if (step.do === 'sync')
        paths.push(step.file, ...(step.expect?.outputs ?? []).map((o) => o.file));
      if (step.do === 'wait') paths.push(...(step.until.outbound ?? []).map((o) => o.file));
      if (step.do === 'wait')
        paths.push(...(step.until.archives ?? []).flatMap((a) => a.file ?? []));
    }
    paths.push(...(m.expect.archives ?? []).flatMap((a) => a.file ?? []));
    for (const binding of Object.values(m.channels ?? {}))
      paths.push(...(binding.prepare?.files ?? []).map((f) => f.file));
  }
  return paths;
}

/**
 * Every `ignore` entry of the manifest, and every capture field address (CR-037 section 7), in
 * the ignore syntax. Format 2 entries may end in `?` (CR-037 section 14).
 */
function addresses(m: Manifest): string[] {
  const entries = (m.expect.outbound ?? []).flatMap((o) => o.ignore ?? []);
  if (m.format === 1) return entries;
  for (const step of m.steps ?? []) {
    if (step.do === 'wait')
      entries.push(...(step.until.outbound ?? []).flatMap((o) => o.ignore ?? []));
    if (step.do === 'capture' && 'outbound' in step.from) entries.push(step.from.field);
  }
  return entries.map((e) => e.replace(/\?$/, ''));
}

/**
 * A drop step with `substitute: true` may use only captures defined by earlier steps, and only
 * well-formed capture tokens (CR-037 section 7). A template that is not UTF-8 fails when run.
 */
async function checkTemplates(m: Manifest2, folder: string, name: string): Promise<void> {
  const known = new Set<string>();
  for (const [i, step] of (m.steps ?? []).entries()) {
    if (step.do === 'capture') known.add(step.name);
    if (step.do !== 'drop' || step.substitute !== true) continue;
    const text = (await readFile(insideFolder(folder, step.file, name))).toString('utf8');
    for (const [, capture = ''] of text.matchAll(CAPTURE_IN_TEXT)) {
      const rule = !NAME.test(capture)
        ? 'unknown token'
        : known.has(capture)
          ? undefined
          : 'capture used before it is defined';
      if (rule !== undefined)
        throw new UsageError(`Scenario ${name}: invalid manifest (steps.${i}.file: ${rule})`);
    }
  }
}

/**
 * Every bound channel is a channel of the bundle, and its `{twin.*}` tokens fit its type (CR-037
 * section 5); every channel fault fits its channel (CR-037 section 11, WP-314n). A bundle that
 * cannot be read is left to the setup, which refuses it.
 */
async function checkChannels(m: Manifest2, folder: string, name: string): Promise<void> {
  if (m.channels === undefined && m.secrets === undefined && faultSteps(m).length === 0) return;
  const read = readBundleArchive(await readFile(insideFolder(folder, m.bundle, name)));
  if (!read.ok) return;
  const channels = new Map(
    read.content.channels.map((c) => [
      c.code,
      { type: String(c.type), direction: String(c.direction) },
    ]),
  );
  const invalid = (rule: string) => new UsageError(`Scenario ${name}: invalid manifest (${rule})`);
  for (const [code, binding] of Object.entries(m.channels ?? {})) {
    const type = channels.get(code)?.type;
    if (type === undefined) throw invalid(`channels.${code}: names no channel of the bundle`);
    const direction = channels.get(code)?.direction.toLowerCase();
    const misplaced = misplacedTwinTokens(binding, type, direction);
    if (misplaced.length > 0) {
      // WP-608h: the `as2` tokens fit one direction each (CR-065 section 1).
      const of = type === 'as2' ? `type as2 (${direction})` : `type ${type}`;
      throw invalid(`channels.${code}: ${misplaced.join(', ')} not available for ${of}`);
    }
  }
  // CR-065 section 1: a secret token fits its channel's type too.
  for (const [code, fields] of Object.entries(m.secrets ?? {})) {
    const type = channels.get(code)?.type;
    const misplaced = type === undefined ? [] : misplacedTwinTokens(fields, type);
    if (misplaced.length > 0) {
      throw invalid(`secrets.${code}: ${misplaced.join(', ')} not available for type ${type}`);
    }
  }
  const problems = faultProblems(m, channels);
  if (problems.length > 0) throw invalid(problems.join('; '));
}

/** One schema issue as `path`, `path: unknown field x` or `path: <rule>`; never a value. */
function describeIssue(i: z.core.$ZodIssue): string {
  const path = i.path.join('.') || '(root)';
  if (i.code === 'unrecognized_keys') return `${path}: unknown field ${i.keys.join(', ')}`;
  if (i.code === 'custom' && i.params?.named === true) return `${path}: ${i.message}`;
  return path;
}

/** Reads and validates one scenario folder. Errors name the scenario and field, never values. */
export async function loadScenario(folder: string, set: SetId): Promise<Scenario> {
  const name = folder.split(sep).at(-1) ?? '';
  if (!NAME.test(name)) {
    throw new UsageError(
      `Set ${set}: a scenario folder name is not lower-case letters, digits and -`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(await readFile(join(folder, 'scenario.json'), 'utf8'));
  } catch {
    throw new UsageError(`Scenario ${name}: scenario.json is missing or not JSON`);
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    const fields = parsed.error.issues.map(describeIssue);
    throw new UsageError(`Scenario ${name}: invalid manifest (${fields.join('; ')})`);
  }
  const manifest = parsed.data;
  // CR-065 section 1: format 1 has no tokens in `secrets` (the unknown-token rule).
  for (const [code, fields] of Object.entries(
    manifest.format === 1 ? (manifest.secrets ?? {}) : {},
  ))
    for (const [field, value] of Object.entries(fields))
      if (TOKENS.some((t) => value.includes(t)))
        throw new UsageError(
          `Scenario ${name}: invalid manifest (secrets.${code}.${field}: unknown token)`,
        );
  if (manifest.set !== set) {
    throw new UsageError(`Scenario ${name}: set does not match its folder`);
  }
  for (const rel of manifestPaths(manifest)) {
    await checkReal(folder, insideFolder(folder, rel, name), name);
  }
  for (const entry of addresses(manifest)) {
    try {
      parseIgnore(entry);
    } catch (error) {
      throw new UsageError(`Scenario ${name}: ${(error as Error).message}`);
    }
  }
  if (manifest.format === 2) {
    await checkTemplates(manifest, folder, name);
    await checkChannels(manifest, folder, name);
  }
  return { name, set, critical: manifest.tags[0] === 'critical', folder, manifest };
}

/** The scenarios of the chosen sets (all sets present when none is chosen), by set then name. */
export async function loadScenarios(root: string, only?: SetId): Promise<Scenario[]> {
  const sets = only === undefined ? SETS : [only];
  const out: Scenario[] = [];
  for (const set of sets) {
    const dir = join(root, 'sets', set);
    let entries: string[];
    try {
      entries = (await readdir(dir)).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const folder = join(dir, entry);
      if (!(await stat(folder)).isDirectory()) continue;
      out.push(await loadScenario(folder, set));
    }
  }
  if (out.length === 0) {
    throw new UsageError(
      only === undefined ? 'No scenarios under sets/' : `No scenarios in set ${only}`,
    );
  }
  return out;
}
