/**
 * Diagnostics stack.int.test.ts adds to an AC1 failure: compose's view of the services stack:health
 * named unhealthy. CI logs are public, so every line is redacted before it is printed, and every
 * compose call is bounded so the diagnostics can never hide the failure they explain.
 */

export const DIAGNOSTIC_TIMEOUT_MS = 30_000;

export interface RunOptions {
  timeout: number;
  killSignal: NodeJS.Signals;
}

/** Runs `docker compose <args>` for the stack under test. */
export type ComposeRunner = (
  args: string[],
  options: RunOptions,
) => Promise<{ stdout: string; stderr: string }>;

/** Key names whose value is a secret: `password=x`, `Password: x`, `FTP_USER_PASS=x`, `"token":"x"`. */
const SECRET_KEY =
  /\b([\w.-]*(?:passw(?:or)?d|pass|pwd|secret|token|api[_-]?key|access[_-]?key|credentials?)[\w.-]*)(["']?[ \t]*[=:][ \t]*["']?)(?!\*\*\*)([^\s"',;]+)/gi;

/** `scheme://user:password@host` */
const URL_USERINFO = /(\b[a-z][\w+.-]*:\/\/[^\s:@/]+):[^\s@/]+@/gi;

/**
 * `user:password`, and atmoz/sftp's `user:password:uid:gid:dir`, as a whole word. The second part
 * must not be all digits, so `host:port` and `12:34:56` stay readable.
 */
const USER_PASSWORD =
  /(?<=^|[\s"'=([,])([A-Za-z_][\w.-]*):(?!\/\/)(?!\d+(?:[\s"')\],:]|$))[^\s"')\],]+/gm;

/** Replaces anything shaped like a credential with `***`. */
export function redactSecrets(text: string): string {
  return text
    .replace(URL_USERINFO, '$1:***@')
    .replace(SECRET_KEY, '$1$2***')
    .replace(USER_PASSWORD, '$1:***');
}

function reason(error: unknown): string {
  const e = error as { killed?: boolean; signal?: string | null; message?: string };
  if (e.killed) return `timed out after ${DIAGNOSTIC_TIMEOUT_MS / 1000}s (${e.signal ?? 'killed'})`;
  if (e.signal) return `killed by ${e.signal}`;
  return redactSecrets(e.message ?? String(error)).slice(0, 2_000);
}

/**
 * Compose's view of the services stack:health named unhealthy: each container's service, state,
 * health and exit code (never the Command column, which shows sftp's user spec) and their last log
 * lines. In CI greenmail has refused connections for a whole run, from `up` through AC6, and the
 * probe output alone cannot say whether its container exited or never listened. Returns '' when
 * nothing was unhealthy, and never throws.
 */
export async function stackState(stderr: string, compose: ComposeRunner): Promise<string> {
  const failed = /^unhealthy: (.+)$/m.exec(stderr)?.[1]?.split(', ') ?? [];
  if (failed.length === 0) return '';
  const options: RunOptions = { timeout: DIAGNOSTIC_TIMEOUT_MS, killSignal: 'SIGKILL' };
  const steps: { args: string[]; header: string }[] = [
    {
      args: ['ps', '--all', '--format', '{{.Service}}\t{{.State}}\t{{.Health}}\t{{.ExitCode}}'],
      header: 'SERVICE\tSTATE\tHEALTH\tEXIT CODE\n',
    },
    { args: ['logs', '--no-color', '--tail', '50', ...failed], header: '' },
  ];
  const parts: string[] = [];
  for (const { args, header } of steps) {
    let out: string;
    try {
      const { stdout, stderr: err } = await compose(args, options);
      out = `${header}${redactSecrets(`${stdout}${err}`)}`;
    } catch (error) {
      out = `diagnostics unavailable: ${reason(error)}`;
    }
    parts.push(`docker compose ${args.join(' ')}:\n${out}`);
  }
  return parts.join('\n');
}
