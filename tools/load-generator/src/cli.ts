import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { ChaosAws } from '@spur/adapters-aws/chaos';
import { CHAOS_USAGE } from './chaos/command.ts';
import { COMMANDS, COMMANDS_USAGE, runCommand } from './commands.ts';
import { type LoadOptions, parseLoadOptions } from './config.ts';
import { formatLoadReport, type LoadDeps, runLoad } from './run.ts';
import type { OpenedSearch, OpenedStores, TargetChoice } from './stores.ts';
import { folderTarget } from './targets/folder.ts';
import { httpTarget } from './targets/http.ts';
import { s3Target } from './targets/s3.ts';
import { sftpTarget } from './targets/sftp.ts';
import type { LoadTarget } from './targets/types.ts';

export const USAGE = `Usage: spur-load --channel <folder|sftp|http|s3> [options]

Sends synthetic partners' files at a target rate through a channel twin (NFR-02, local only).
  --partners <n>      synthetic partners (default 10)
  --rate <n>          files per second (default 50)
  --duration <s>      seconds (default 60)
  --mode <m>          steady or burst (default steady)
  --burst-size <n>    files per burst (default one second's worth)
  --seed <seed>       same seed, same file set (default 1)
  --lines <n>         line items per file (default 3)
  --max-in-flight <n> concurrent sends (default 256)
  --folder <dir>      folder channel: the watched folder
  --url <url>         http channel: the http-in channel URL; --api-key <key>
  --json              print the report as JSON
  --summary <file>    write the report as the intake summary \`spur-load report\` reads
                      (NFR-01 --steady, NFR-02 --burst; http channel)
SFTP and S3 settings come from SPUR_LOAD_SFTP_HOST, SPUR_LOAD_SFTP_PORT, SPUR_LOAD_SFTP_USER,
SPUR_LOAD_SFTP_PASSWORD, SPUR_LOAD_SFTP_DIR, SPUR_LOAD_SFTP_HOST_KEYS (comma-separated SHA-256
host key fingerprints to pin; default the twin's dev-only keys), SPUR_LOAD_S3_ENDPOINT,
SPUR_LOAD_S3_BUCKET, SPUR_LOAD_S3_PREFIX, SPUR_LOAD_S3_REGION, SPUR_LOAD_S3_ACCESS_KEY_ID and
SPUR_LOAD_S3_SECRET_ACCESS_KEY; the defaults match docker/.env.example. Exit 1 on any send error.

${COMMANDS_USAGE}${CHAOS_USAGE}`;

export interface LoadCliIo {
  env: Record<string, string | undefined>;
  out(text: string): void;
  err(text: string): void;
  /** Opens the target; tests replace it. */
  openTarget?: (o: LoadOptions) => Promise<LoadTarget>;
  /** The fetch of `spur-load queries`; tests replace it. */
  fetch?: typeof fetch;
  /** The search index of a staging command's target; tests replace it. */
  openSearch?: (
    choice: TargetChoice,
    env: Record<string, string | undefined>,
  ) => Promise<OpenedSearch>;
  /** The tracking store and search index of a staging command's target; tests replace it. */
  openStores?: (
    choice: TargetChoice,
    env: Record<string, string | undefined>,
  ) => Promise<OpenedStores>;
  /** The AWS calls of `spur-load chaos` (WP-608b); tests replace them. */
  openChaosAws?: (options: { region?: string }) => ChaosAws;
  /** The wait of `spur-load chaos throttle`, ended by `signal`; tests replace it. */
  sleepFor?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Where `spur-load chaos throttle` hears an interrupt; default SIGINT and SIGTERM. */
  onInterrupt?: (onInterrupt: () => void) => () => void;
  now: () => number;
  wallClock: () => Date;
  sleep: (ms: number) => Promise<void>;
}

export const FROM_ENV: Readonly<Record<string, string>> = {
  sftpHost: 'SPUR_LOAD_SFTP_HOST',
  sftpPort: 'SPUR_LOAD_SFTP_PORT',
  sftpUser: 'SPUR_LOAD_SFTP_USER',
  sftpPassword: 'SPUR_LOAD_SFTP_PASSWORD',
  sftpDir: 'SPUR_LOAD_SFTP_DIR',
  sftpHostKeys: 'SPUR_LOAD_SFTP_HOST_KEYS',
  s3Endpoint: 'SPUR_LOAD_S3_ENDPOINT',
  s3Bucket: 'SPUR_LOAD_S3_BUCKET',
  s3Prefix: 'SPUR_LOAD_S3_PREFIX',
  s3Region: 'SPUR_LOAD_S3_REGION',
  s3AccessKeyId: 'SPUR_LOAD_S3_ACCESS_KEY_ID',
  s3SecretAccessKey: 'SPUR_LOAD_S3_SECRET_ACCESS_KEY',
};

/** The twin a run sends to. */
export function openTarget(o: LoadOptions, wallClock: () => Date): Promise<LoadTarget> {
  switch (o.channel) {
    case 'folder':
      return folderTarget(o.folder as string);
    case 'http':
      return Promise.resolve(httpTarget(o.url as string, o.apiKey ? { apiKey: o.apiKey } : {}));
    case 's3':
      return Promise.resolve(
        s3Target({
          endpoint: o.s3Endpoint,
          bucket: o.s3Bucket,
          prefix: o.s3Prefix,
          region: o.s3Region,
          accessKeyId: o.s3AccessKeyId,
          secretAccessKey: o.s3SecretAccessKey,
          now: wallClock,
        }),
      );
    case 'sftp':
      return sftpTarget({
        host: o.sftpHost,
        port: o.sftpPort,
        username: o.sftpUser,
        password: o.sftpPassword,
        dir: o.sftpDir,
        sessions: o.sftpSessions,
        hostKeys: o.sftpHostKeys,
      });
  }
}

/** `spur-load`; returns the exit code. */
export async function main(argv: readonly string[], io: LoadCliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== undefined && Object.hasOwn(COMMANDS, command)) {
    return runCommand(command, rest, {
      ...io,
      openTarget: io.openTarget ?? ((o) => openTarget(o, io.wallClock)),
    });
  }
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: [...argv],
      options: {
        channel: { type: 'string' },
        partners: { type: 'string' },
        rate: { type: 'string' },
        duration: { type: 'string' },
        mode: { type: 'string' },
        'burst-size': { type: 'string' },
        seed: { type: 'string' },
        lines: { type: 'string' },
        'max-in-flight': { type: 'string' },
        folder: { type: 'string' },
        url: { type: 'string' },
        'api-key': { type: 'string' },
        json: { type: 'boolean' },
        summary: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }).values;
  } catch {
    io.err(USAGE);
    return 2;
  }
  if (values.help === true) {
    io.out(USAGE);
    return 0;
  }
  const input: Record<string, unknown> = {};
  for (const [option, name] of Object.entries(FROM_ENV)) {
    const value = io.env[name];
    if (value !== undefined && value !== '') input[option] = value;
  }
  const flags: Record<string, string> = {
    channel: 'channel',
    partners: 'partners',
    rate: 'rate',
    duration: 'duration',
    mode: 'mode',
    'burst-size': 'burstSize',
    seed: 'seed',
    lines: 'lines',
    'max-in-flight': 'maxInFlight',
    folder: 'folder',
    url: 'url',
    'api-key': 'apiKey',
  };
  for (const [flag, option] of Object.entries(flags)) {
    if (values[flag] !== undefined) input[option] = values[flag];
  }
  let options: LoadOptions;
  try {
    options = parseLoadOptions(input);
  } catch (error) {
    io.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  let target: LoadTarget;
  try {
    target = await (io.openTarget ?? ((o) => openTarget(o, io.wallClock)))(options);
  } catch {
    io.err(`Could not open the ${options.channel} twin\n`);
    return 2;
  }
  const deps: LoadDeps = { target, now: io.now, sleep: io.sleep };
  try {
    const startedAt = io.wallClock().toISOString();
    const report = await runLoad(options, deps);
    if (typeof values.summary === 'string') {
      // The window to pass to `spur-load report --run` is startedAt/finishedAt and a margin.
      const summary = {
        kind: 'intake',
        ...report,
        startedAt,
        finishedAt: io.wallClock().toISOString(),
      };
      await writeFile(values.summary, JSON.stringify(summary, null, 2));
    }
    io.out(
      values.json === true ? `${JSON.stringify(report, null, 2)}\n` : formatLoadReport(report),
    );
    return report.errors === 0 ? 0 : 1;
  } finally {
    await target.close();
  }
}
