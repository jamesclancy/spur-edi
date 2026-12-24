import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { parseIgnore } from './compare/ignore.ts';
import { UsageError } from './errors.ts';
import { isInside } from './paths.ts';

/** The holdout sets and their phases (specs/holdout-format.md). */
export const SETS = ['A', 'B', 'C', 'D'] as const;
export type SetId = (typeof SETS)[number];

export { UsageError };

const NAME = /^[a-z0-9-]+$/;

/** A path relative to the scenario folder; that it stays inside is checked on load. */
const relPath = z.string().min(1);
const glob = z.string().min(1);

/**
 * A remote file name dropped into a twin folder: a plain name, never a path. No `/`, `\\` or NUL,
 * not `.` or `..`, and no leading `.`, which the channel watcher treats as a temp name.
 */
export function isPlainFileName(name: string): boolean {
  return name.length > 0 && !/[/\\\0]/.test(name) && !name.startsWith('.');
}
const remoteName = z.string().refine(isPlainFileName, 'A plain file name');

/** Artifact match fields (format "expect.artifacts"; `channel` as the acks example uses it). */
export const matchSchema = z.strictObject({
  kind: z.enum(['file', 'document']).optional(),
  direction: z.enum(['in', 'out']).optional(),
  filename: z.string().optional(),
  messageType: z.string().optional(),
  businessRef: z.string().optional(),
  controlRef: z.string().optional(),
  channel: z.string().optional(),
});
export type Match = z.infer<typeof matchSchema>;

const count = z.number().int().min(0).optional();

const STATUSES = ['queued', 'processing', 'ok', 'error', 'discarded', 'superseded'] as const;
const STAGES = ['received', 'parsed', 'translated', 'enveloped', 'sent'] as const;
const ACK_STATES = ['expected', 'accepted', 'partial', 'rejected', 'overdue'] as const;

/** `scenario.json`, format 1 (specs/holdout-format.md "Manifest"). Unknown fields are rejected. */
export const manifestSchema = z.strictObject({
  format: z.literal(1),
  set: z.enum(SETS),
  tags: z.tuple([z.enum(['critical', 'standard'])]),
  description: z
    .string()
    .min(1)
    .refine((d) => !/[\r\n]/.test(d), 'One line'),
  bundle: relPath,
  secrets: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  inbound: z
    .array(
      z
        .strictObject({
          channel: z.string().min(1),
          file: relPath,
          name: remoteName.optional(),
          afterSeconds: z.number().min(0).default(0),
        })
        // The default name is the file's base name, so it must be a plain file name too.
        .refine((i) => i.name !== undefined || isPlainFileName(basename(i.file)), {
          message: 'A plain file name',
          path: ['name'],
        }),
    )
    .min(1),
  expect: z
    .strictObject({
      outbound: z
        .array(
          z.strictObject({
            channel: z.string().min(1),
            name: glob,
            file: relPath,
            compare: z.enum(['byte', 'semantic']),
            ignore: z.array(z.string().min(1)).optional(),
          }),
        )
        .optional(),
      extraOutbound: z.array(z.strictObject({ channel: z.string().min(1), name: glob })).optional(),
      artifacts: z
        .array(
          z.strictObject({
            match: matchSchema,
            count,
            status: z.enum(STATUSES).optional(),
            stage: z.enum(STAGES).optional(),
          }),
        )
        .optional(),
      acks: z
        .array(z.strictObject({ match: matchSchema, count, ackState: z.enum(ACK_STATES) }))
        .optional(),
      errors: z
        .array(
          z.strictObject({
            match: matchSchema,
            count,
            code: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
            tenantCode: z.string().optional(),
          }),
        )
        .optional(),
    })
    .default({}),
  timeBudgetSeconds: z.number().positive(),
});
export type Manifest = z.infer<typeof manifestSchema>;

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
  return [
    m.bundle,
    ...m.inbound.map((i) => i.file),
    ...(m.expect.outbound ?? []).map((o) => o.file),
  ];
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
    const fields = parsed.error.issues.map((i) => {
      const path = i.path.join('.') || '(root)';
      return i.code === 'unrecognized_keys' ? `${path}: unknown field ${i.keys.join(', ')}` : path;
    });
    throw new UsageError(`Scenario ${name}: invalid manifest (${fields.join('; ')})`);
  }
  const manifest = parsed.data;
  if (manifest.set !== set) {
    throw new UsageError(`Scenario ${name}: set does not match its folder`);
  }
  for (const rel of manifestPaths(manifest)) {
    await checkReal(folder, insideFolder(folder, rel, name), name);
  }
  for (const entry of (manifest.expect.outbound ?? []).flatMap((o) => o.ignore ?? [])) {
    try {
      parseIgnore(entry);
    } catch (error) {
      throw new UsageError(`Scenario ${name}: ${(error as Error).message}`);
    }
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
