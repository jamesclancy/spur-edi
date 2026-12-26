import { type HookReference, hookReferenceSchema, SpurError } from '@spur/domain';
import { z } from 'zod';

// Settings every inbound channel type shares (REQ-CH-002, REQ-CH-007, Q-049). Each inbound
// type composes them into its own strict schema with `inboundSettingsSchema(shape)`.

/** Which listed names a poll picks up: a glob on the file name, or a regular expression. */
export const includeFilterSchema = z.strictObject({
  kind: z.enum(['glob', 'regex']),
  pattern: z.string().min(1).max(500),
});
export type IncludeFilter = z.infer<typeof includeFilterSchema>;

export const POST_ACTIONS = ['delete', 'move', 'leave'] as const;
export type PostAction = (typeof POST_ACTIONS)[number];
/**
 * Post-actions a type may add to its own schema: `markSeen` for `imap` (WP-406), `none` and
 * `update` for `database` (WP-707, Q-745).
 */
export const TYPE_POST_ACTIONS = ['markSeen', 'none', 'update'] as const;
export type InboundPostAction = PostAction | (typeof TYPE_POST_ACTIONS)[number];

/** What the receive stage does with a duplicate file (REQ-CH-003). SPEC-Q-254 */
export const DUPLICATE_POLICIES = ['skip', 'error', 'allow'] as const;
export type DuplicatePolicy = (typeof DUPLICATE_POLICIES)[number];

/** Defaults: conservative choices that never remove a partner's file unless asked. */
export const COMMON_INBOUND_DEFAULTS = {
  minAgeSeconds: 60,
  postAction: 'leave',
  maxFilesPerPoll: 100,
  maxConcurrency: 4,
  duplicatePolicy: 'error',
  duplicateWindowDays: 30,
} as const;

export const commonInboundShape = {
  include: includeFilterSchema.optional(),
  /** A file seen for the first time is picked up only when it is at least this old (Q-049). */
  minAgeSeconds: z
    .number()
    .int()
    .nonnegative()
    .max(86_400)
    .default(COMMON_INBOUND_DEFAULTS.minAgeSeconds),
  postAction: z.enum(POST_ACTIONS).default(COMMON_INBOUND_DEFAULTS.postAction),
  /** Remote folder for `postAction: move`. */
  moveTo: z.string().min(1).max(1024).optional(),
  maxFilesPerPoll: z
    .number()
    .int()
    .positive()
    .max(10_000)
    .default(COMMON_INBOUND_DEFAULTS.maxFilesPerPoll),
  /** Simultaneous downloads in one poll (REQ-CH-007, Q-049). */
  maxConcurrency: z
    .number()
    .int()
    .positive()
    .max(32)
    .default(COMMON_INBOUND_DEFAULTS.maxConcurrency),
  duplicatePolicy: z.enum(DUPLICATE_POLICIES).default(COMMON_INBOUND_DEFAULTS.duplicatePolicy),
  /** The same name and bytes on the channel within this many days is a duplicate (REQ-CH-003). */
  duplicateWindowDays: z
    .number()
    .int()
    .positive()
    .max(365)
    .default(COMMON_INBOUND_DEFAULTS.duplicateWindowDays),
};

export interface CommonInboundSettings {
  include?: IncludeFilter | undefined;
  minAgeSeconds: number;
  postAction: InboundPostAction;
  moveTo?: string | undefined;
  maxFilesPerPoll: number;
  maxConcurrency: number;
  duplicatePolicy: DuplicatePolicy;
  duplicateWindowDays: number;
}

function refineCommon(input: object, ctx: z.RefinementCtx): void {
  const value = input as Partial<CommonInboundSettings>;
  if (value.postAction === 'move' && value.moveTo === undefined) {
    ctx.addIssue({ code: 'custom', path: ['moveTo'], message: 'moveTo is required for move' });
  }
  if (value.postAction !== 'move' && value.moveTo !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['moveTo'], message: 'moveTo is only used with move' });
  }
  if (value.include?.kind === 'regex') {
    try {
      new RegExp(value.include.pattern, 'u');
    } catch {
      ctx.addIssue({ code: 'custom', path: ['include', 'pattern'], message: 'Invalid regex' });
    }
  }
}

/** A strict inbound settings schema: the common fields plus the type's own fields. */
export function inboundSettingsSchema<T extends z.ZodRawShape>(shape: T) {
  // A type's own field replaces the common one of the same name (e.g. a narrower postAction).
  const merged = { ...commonInboundShape, ...shape } as Omit<typeof commonInboundShape, keyof T> &
    T;
  return z.strictObject(merged).superRefine(refineCommon);
}

/** The common fields alone, for reading them back from parsed settings of any inbound type. */
export const commonInboundSettingsSchema = z
  .object({
    ...commonInboundShape,
    postAction: z
      .enum([...POST_ACTIONS, ...TYPE_POST_ACTIONS])
      .default(COMMON_INBOUND_DEFAULTS.postAction),
  })
  .superRefine(refineCommon) as unknown as z.ZodType<CommonInboundSettings>;

/** Reads the common inbound fields from a channel's settings. Fails with CONFIG_INVALID. */
export function parseCommonInboundSettings(settings: unknown): CommonInboundSettings {
  const parsed = commonInboundSettingsSchema.safeParse(settings);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'Invalid channel settings', {
      details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
    });
  }
  return parsed.data;
}

// Settings every outbound channel type shares (CR-030 decision 4). Each outbound type spreads
// `commonOutboundShape` into its own strict schema; an inbound schema does not, so a filename
// hook on an inbound channel is an unknown key and is refused with CONFIG_INVALID.

export const commonOutboundShape = {
  /** A hook that names the outbound file (CR-030 decision 4, SPEC-Q-385); WP-319 calls it. */
  filenameHook: hookReferenceSchema.optional(),
};

export interface CommonOutboundSettings {
  filenameHook?: HookReference | undefined;
}

/** The common fields alone, for reading them back from parsed settings of any outbound type. */
export const commonOutboundSettingsSchema = z.object(commonOutboundShape);

/** Reads the common outbound fields from a channel's settings. Fails with CONFIG_INVALID. */
export function parseCommonOutboundSettings(settings: unknown): CommonOutboundSettings {
  const parsed = commonOutboundSettingsSchema.safeParse(settings);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'Invalid channel settings', {
      details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
    });
  }
  return parsed.data;
}

const GLOB_SPECIAL = /[\\^$.|+(){}[\]]/g;

/**
 * Glob on a file name: `*` is any run of characters except `/`, `?` is one such character,
 * `[abc]` and `[!abc]` are character classes. Matching is case sensitive and whole-name.
 */
export function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === '*') source += '[^/]*';
    else if (c === '?') source += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end === -1) {
        source += '\\[';
        continue;
      }
      let body = glob.slice(i + 1, end);
      const negate = body.startsWith('!');
      if (negate) body = body.slice(1);
      source += `[${negate ? '^' : ''}${body.replace(/[\\\]^]/g, '\\$&')}]`;
      i = end;
    } else source += c.replace(GLOB_SPECIAL, '\\$&');
  }
  return new RegExp(`^${source}$`, 'u');
}

/** A predicate on file names for the channel's `include` setting; no filter matches all. */
export function createNameFilter(include: IncludeFilter | undefined): (name: string) => boolean {
  if (include === undefined) return () => true;
  const re =
    include.kind === 'glob' ? globToRegExp(include.pattern) : new RegExp(include.pattern, 'u');
  return (name) => re.test(name);
}
