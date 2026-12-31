// Schema pieces shared by manifest formats 1 and 2 (specs/holdout-format.md "Manifest", CR-037).
import { basename } from 'node:path';
import { z } from 'zod';

/** The holdout sets and their phases (specs/holdout-format.md); `E` is format 2 only (CR-093). */
export const SETS = ['A', 'B', 'C', 'D', 'E'] as const;
export type SetId = (typeof SETS)[number];
/** The sets a format 1 manifest may name. */
export const FORMAT1_SETS = ['A', 'B', 'C', 'D'] as const;

/** Scenario names, step ids and capture names: lower-case letters, digits and `-`. */
export const NAME = /^[a-z0-9-]+$/;

/** A path relative to the scenario folder; that it stays inside is checked on load. */
export const relPath = z.string().min(1);
export const glob = z.string().min(1);

/**
 * A remote file name dropped into a twin folder: a plain name, never a path. No `/`, `\\` or NUL,
 * not `.` or `..`, and no leading `.`, which the channel watcher treats as a temp name.
 */
export function isPlainFileName(name: string): boolean {
  return name.length > 0 && !/[/\\\0]/.test(name) && !name.startsWith('.');
}
export const remoteName = z.string().refine(isPlainFileName, 'A plain file name');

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
/**
 * A match as the checks read it: format 2 may also name an artifact `id`, by a capture only
 * (Q-550).
 */
export type Match = z.infer<typeof matchSchema> & { id?: string | undefined };

export const count = z.number().int().min(0).optional();

export const STATUSES = ['queued', 'processing', 'ok', 'error', 'discarded', 'superseded'] as const;
export const STAGES = ['received', 'parsed', 'translated', 'enveloped', 'sent'] as const;
export const ACK_STATES = ['expected', 'accepted', 'partial', 'rejected', 'overdue'] as const;
export const errorCode = z.string().regex(/^[A-Z][A-Z0-9_]*$/);

export const head = {
  set: z.enum(SETS),
  tags: z.tuple([z.enum(['critical', 'standard'])]),
  description: z
    .string()
    .min(1)
    .refine((d) => !/[\r\n]/.test(d), 'One line'),
  bundle: relPath,
  secrets: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  timeBudgetSeconds: z.number().positive(),
};

/** A drop's default remote name is the file's base name, so it must be a plain file name too. */
export const defaultNameRule: [
  (i: { name?: string | undefined; file: string }) => boolean,
  { message: string; path: PropertyKey[] },
] = [
  (i) => i.name !== undefined || isPlainFileName(basename(i.file)),
  { message: 'A plain file name', path: ['name'] },
];

export const inboundSchema = z
  .array(
    z
      .strictObject({
        channel: z.string().min(1),
        file: relPath,
        name: remoteName.optional(),
        afterSeconds: z.number().min(0).default(0),
      })
      .refine(...defaultNameRule),
  )
  .min(1);

export const outboundEntry = {
  channel: z.string().min(1),
  name: glob,
  file: relPath,
  compare: z.enum(['byte', 'semantic']),
  ignore: z.array(z.string().min(1)).optional(),
};
export const extraOutboundSchema = z.array(
  z.strictObject({ channel: z.string().min(1), name: glob }),
);
export const artifactEntry = {
  match: matchSchema,
  count,
  status: z.enum(STATUSES).optional(),
  stage: z.enum(STAGES).optional(),
};
export const errorEntry = {
  match: matchSchema,
  count,
  code: errorCode,
  tenantCode: z.string().optional(),
};
