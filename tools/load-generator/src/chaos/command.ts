import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { type ChaosAws, createChaosAws } from '@spur/adapters-aws/chaos';
import { z } from 'zod';
import { FROM_ENV, type LoadCliIo, openTarget } from '../cli.ts';
import { parseLoadOptions } from '../config.ts';
import { guardAwsResources, RefusedTarget } from '../stores.ts';
import {
  duplicateFile,
  type LeverIo,
  LeverRefused,
  REDRIVE_QUEUES,
  redrive,
  slowPartner,
  THROTTLE_FUNCTIONS,
  throttle,
} from './levers.ts';

export const CHAOS_USAGE = `Staging chaos levers (Q-705); each needs --env test|staging, and --confirm unless --dry-run,
which prints the calls and makes none:
  spur-load chaos throttle --env <e> --function <${THROTTLE_FUNCTIONS.join('|')}> [--seconds 300]
  spur-load chaos redrive --env <e> --queue <${REDRIVE_QUEUES.join('|')}> --region <r> --account <id>
  spur-load chaos slow-partner --env <e> --sim-url <partner-simulator service URL> [--seed <s>]
  spur-load chaos duplicate-file --env <e> --channel <http|sftp|s3> [--url <url> --api-key <key>]
      [--seed <s>] [--lines 3]
`;

const env = z.enum(['test', 'staging']);
const seed = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,64}$/)
  .default('chaos');
const schemas = {
  throttle: z.object({
    env,
    function: z.enum(THROTTLE_FUNCTIONS),
    seconds: z.coerce.number().int().min(1).max(3_600).default(300),
  }),
  redrive: z.object({
    env,
    queue: z.enum(REDRIVE_QUEUES),
    region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/),
    account: z.string().regex(/^\d{12}$/),
  }),
  'slow-partner': z.object({ env, 'sim-url': z.url({ protocol: /^https?$/ }), seed }),
  'duplicate-file': z.object({
    env,
    channel: z.enum(['http', 'sftp', 's3']),
    url: z.url().optional(),
    'api-key': z.string().min(1).optional(),
    seed,
    lines: z.coerce.number().int().min(1).max(1_000).default(3),
  }),
} as const;
type Lever = keyof typeof schemas;

class ChaosUsage extends Error {}

/** Waits `ms`; an abort ends the wait and cancels its timer, so the process can exit at once. */
const cancellableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  delay(ms, undefined, { signal }).catch((error: unknown) => {
    if (signal.aborted) return;
    throw error;
  });

function processInterrupts(onInterrupt: () => void): () => void {
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, onInterrupt);
  return () => {
    for (const s of ['SIGINT', 'SIGTERM'] as const) process.off(s, onInterrupt);
  };
}

/** `spur-load chaos <lever>`: 0 done, 1 a lever that failed, 2 a usage error or refusal. */
export async function chaosCommand(argv: string[], io: LoadCliIo): Promise<number> {
  try {
    return await run(argv, io);
  } catch (error) {
    if (
      error instanceof ChaosUsage ||
      error instanceof LeverRefused ||
      error instanceof RefusedTarget ||
      String((error as { code?: unknown }).code).startsWith('ERR_PARSE_ARGS')
    ) {
      io.err(`${(error as Error).message}\n${CHAOS_USAGE}`);
      return 2;
    }
    throw error;
  }
}

async function run(argv: string[], io: LoadCliIo): Promise<number> {
  const [lever, ...rest] = argv;
  if (lever === undefined || !(lever in schemas)) throw new ChaosUsage('Unknown chaos lever');
  const schema = schemas[lever as Lever];
  const strings = Object.keys(schema.shape);
  const { values } = parseArgs({
    args: rest,
    options: {
      ...Object.fromEntries(strings.map((name) => [name, { type: 'string' as const }])),
      'dry-run': { type: 'boolean' },
      confirm: { type: 'boolean' },
    },
  });
  const parsed = schema.safeParse(values);
  if (!parsed.success) {
    const paths = parsed.error.issues.map((i) => i.path.join('.') || '(options)');
    throw new ChaosUsage(`Invalid options: ${[...new Set(paths)].join(', ')}`);
  }
  const dry = values['dry-run'] === true;
  if (!dry && values.confirm !== true) {
    throw new ChaosUsage(
      'Refused: a chaos lever changes a real environment; pass --confirm, or --dry-run to print its calls (Q-690)',
    );
  }
  const o = parsed.data as Record<string, string | number | undefined> & {
    env: 'test' | 'staging';
  };
  // WP-608's guard (Q-690): every resource variable that is set must name a `spur-<env>-…`
  // resource, none may name production, and SPUR_ENV must not name another environment.
  guardAwsResources(io.env, o.env, []);
  if (lever === 'duplicate-file' && o.channel === 's3') guardLoadBucket(io.env, o.env);
  const leverIo: LeverIo = {
    out: io.out,
    sleep: io.sleepFor ?? cancellableSleep,
    onInterrupt: io.onInterrupt ?? processInterrupts,
  };
  const aws = (region?: string): ChaosAws | undefined =>
    dry ? undefined : (io.openChaosAws ?? createChaosAws)(region === undefined ? {} : { region });
  io.out(`chaos ${lever} on ${o.env}${dry ? ' (dry run: no calls are made)' : ''}\n`);
  switch (lever as Lever) {
    case 'throttle':
      await throttle(
        { env: o.env, fn: o.function as ThrottleFunction, seconds: o.seconds as number },
        aws(),
        leverIo,
      );
      return 0;
    case 'redrive': {
      const plan = {
        env: o.env,
        queue: o.queue as (typeof REDRIVE_QUEUES)[number],
        region: String(o.region),
        account: String(o.account),
      };
      await redrive(plan, aws(plan.region), leverIo);
      return 0;
    }
    case 'slow-partner': {
      const fetcher = dry ? undefined : (io.fetch ?? fetch);
      const ok = await slowPartner(
        { simUrl: String(o['sim-url']), seed: String(o.seed) },
        fetcher,
        leverIo,
      );
      return ok ? 0 : 1;
    }
    case 'duplicate-file': {
      const input: Record<string, unknown> = { channel: o.channel, seed: o.seed };
      for (const [option, name] of Object.entries(FROM_ENV)) {
        const value = io.env[name];
        if (value !== undefined && value !== '') input[option] = value;
      }
      if (o.url !== undefined) input.url = o.url;
      if (o['api-key'] !== undefined) input.apiKey = o['api-key'];
      let options: ReturnType<typeof parseLoadOptions>;
      try {
        options = parseLoadOptions(input);
      } catch (error) {
        throw new ChaosUsage((error as Error).message);
      }
      const plan = { channel: String(o.channel), seed: String(o.seed), lines: o.lines as number };
      if (dry) {
        await duplicateFile(plan, undefined, leverIo);
        return 0;
      }
      const target = await (io.openTarget ?? ((x) => openTarget(x, io.wallClock)))(options);
      try {
        await duplicateFile(plan, target, leverIo);
      } finally {
        await target.close();
      }
      return 0;
    }
  }
}

/** The bucket `duplicate-file` writes to on `s3`: a `spur-<env>-…` bucket, never production. */
function guardLoadBucket(env: Record<string, string | undefined>, name: 'test' | 'staging'): void {
  const bucket = env.SPUR_LOAD_S3_BUCKET ?? '';
  if (/spur-(prod|production)-/i.test(bucket) || !bucket.startsWith(`spur-${name}-`)) {
    throw new RefusedTarget(
      `Refused: --env ${name} needs SPUR_LOAD_S3_BUCKET to name a spur-${name}-… bucket; never production (Q-690)`,
    );
  }
}

type ThrottleFunction = (typeof THROTTLE_FUNCTIONS)[number];
