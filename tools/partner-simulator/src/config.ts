import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/** The four personas of section 17 (AC1). */
export const PERSONA_NAMES = ['retailco', 'bigbox', 'flatfile', 'chaos'] as const;
export type PersonaName = (typeof PERSONA_NAMES)[number];

/** Folder with the committed persona definitions. */
export const PERSONA_DIR = join(import.meta.dirname, '../personas');

const party = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9 ._-]{1,35}$/),
  qualifier: z.string().regex(/^[A-Za-z0-9]{1,4}$/),
});
const folder = z.string().regex(/^[A-Za-z0-9._/-]+$/, 'A relative folder path');
const seconds = z.number().nonnegative().max(3600);

const timing = z.strictObject({
  /** How long the checker waits for every expected response. */
  responseTimeoutSeconds: seconds.default(60),
  pollIntervalMs: z.number().int().min(10).max(60_000).default(1000),
  /**
   * Once every expected response is in, how long the checker keeps collecting, so a late
   * unmatched or unexpected response is still reported.
   */
  settleMs: z.number().int().min(0).max(60_000).default(2000),
});

const base = {
  displayName: z.string().min(1).max(64),
  /** The persona's own interchange identifiers. */
  identity: party,
  /** Spur's identifiers as this partner addresses them. */
  spur: party,
  /** Documents sent per run. */
  documents: z.number().int().min(1).max(100).default(1),
  timing: timing.default({ responseTimeoutSeconds: 60, pollIntervalMs: 1000, settleMs: 2000 }),
};

const sftpChannel = z.strictObject({
  kind: z.literal('sftp'),
  /** Where the persona uploads, relative to the SFTP login folder. */
  uploadDir: folder,
  /** Where Spur delivers to this persona. */
  returnDir: folder,
});

export const retailcoSchema = z.strictObject({
  persona: z.literal('retailco'),
  ...base,
  channel: sftpChannel,
  sends: z.strictObject({
    syntax: z.literal('edifact'),
    message: z.literal('ORDERS'),
    version: z.literal('D96A'),
  }),
  expects: z.array(z.enum(['INVOIC', 'CONTRL'])).min(1),
});

export const bigboxSchema = z.strictObject({
  persona: z.literal('bigbox'),
  ...base,
  channel: z.strictObject({
    kind: z.literal('as2-stub'),
    /** The inbound `as2` channel id: the persona drops into `<stubRoot>/inbox/<id>/`. */
    inboxChannelId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    /** The Transfer Family connector id Spur sends with: `<stubRoot>/outbox/<id>/`. */
    outboxConnectorId: z.string().regex(/^c-[0-9a-f]{17}$/),
  }),
  sends: z.strictObject({ syntax: z.literal('x12'), transaction: z.literal('850') }),
  expects: z.array(z.enum(['855', '856', '810', '997'])).min(1),
});

export const flatfileSchema = z.strictObject({
  persona: z.literal('flatfile'),
  ...base,
  channel: z.strictObject({
    kind: z.literal('http'),
    /** The path on the simulator's own server where `http-out` posts confirmations. */
    webhookPath: z.string().regex(/^\/[A-Za-z0-9/_-]+$/),
  }),
  sends: z.strictObject({
    syntax: z.literal('csv'),
    header: z.array(z.string().regex(/^[a-z_]+$/)).min(1),
  }),
  /** The JSON field of a confirmation that names the order it confirms. */
  confirmationKey: z.string().min(1).max(64),
});

export const chaosScenarioSchema = z.enum([
  'non-default-separators',
  'duplicate-file',
  'reused-control-number',
  'late-ack',
  'rejecting-ack',
  'slow-sftp',
  'flaky-sftp',
]);
export type ChaosScenario = z.infer<typeof chaosScenarioSchema>;

export const chaosSchema = z.strictObject({
  persona: z.literal('chaos'),
  ...base,
  channel: sftpChannel,
  scenarios: z.array(chaosScenarioSchema).min(1),
  faults: z.strictObject({
    /** Declared in UNA; each must differ from the ISO 9735 defaults. */
    separators: z.strictObject({
      component: z.string().length(1),
      element: z.string().length(1),
      decimal: z.enum(['.', ',']),
      release: z.string().length(1),
      segment: z.string().length(1),
    }),
    /** Gap between the two uploads of the duplicate file. */
    duplicateGapMs: z.number().int().min(0).max(600_000),
    /** Delay before the late acknowledgement is sent back to Spur. */
    ackDelaySeconds: seconds,
    /** The slow session: latency per chunk and a bandwidth cap. */
    latencyMs: z.number().int().min(0).max(60_000),
    bytesPerSecond: z.number().int().min(1024),
    /** The flaky session drops after this many bytes from the persona. */
    dropAfterBytes: z.number().int().min(1),
    /** Size of the file uploaded through the flaky session; larger than dropAfterBytes. */
    flakyFileLines: z.number().int().min(1).max(100_000),
  }),
});

export const personaSchema = z.discriminatedUnion('persona', [
  retailcoSchema,
  bigboxSchema,
  flatfileSchema,
  chaosSchema,
]);
export type PersonaConfig = z.infer<typeof personaSchema>;
export type RetailcoConfig = z.infer<typeof retailcoSchema>;
export type BigboxConfig = z.infer<typeof bigboxSchema>;
export type FlatfileConfig = z.infer<typeof flatfileSchema>;
export type ChaosConfig = z.infer<typeof chaosSchema>;

/** Validates one persona definition; the error lists paths only, never values. */
export function parsePersona(input: unknown): PersonaConfig {
  const parsed = personaSchema.safeParse(input);
  if (!parsed.success) {
    const paths = parsed.error.issues.map((i) => i.path.join('.') || '(root)');
    throw new Error(`Invalid persona definition at ${[...new Set(paths)].join(', ')}`);
  }
  const persona = parsed.data;
  if (persona.persona === 'chaos') {
    const s = persona.faults.separators;
    if (s.component === ':' || s.element === '+' || s.release === '?' || s.segment === "'") {
      throw new Error('Invalid persona definition at faults.separators: must differ from defaults');
    }
    if (new Set([s.component, s.element, s.decimal, s.release, s.segment]).size !== 5) {
      throw new Error('Invalid persona definition at faults.separators: must be distinct');
    }
  }
  return persona;
}

/** Loads `personas/<name>.json` (or from `dir`) and validates it. */
export function loadPersona(name: PersonaName, dir = PERSONA_DIR): PersonaConfig {
  const persona = parsePersona(JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')));
  if (persona.persona !== name)
    throw new Error(`Persona file ${name}.json defines ${persona.persona}`);
  return persona;
}

export const isPersonaName = (name: string): name is PersonaName =>
  (PERSONA_NAMES as readonly string[]).includes(name);
