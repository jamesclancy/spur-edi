import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

/**
 * WP-853b: GreenMail gives each mail server 2 s to start and then exits (WP-853). Testcontainers
 * starts of the twin take the startup timeout docker/compose.yaml sets, so the two cannot drift.
 */
function composeGreenmailStartupOpt(): string {
  const file = new URL('../../../docker/compose.yaml', import.meta.url);
  const compose = parse(readFileSync(file, 'utf8')) as {
    services?: { greenmail?: { environment?: { GREENMAIL_OPTS?: unknown } } };
  };
  const opts = compose.services?.greenmail?.environment?.GREENMAIL_OPTS;
  const opt =
    typeof opts === 'string'
      ? opts.split(/\s+/).find((o) => o.startsWith('-Dgreenmail.startup.timeout='))
      : undefined;
  if (opt === undefined) {
    throw new Error('docker/compose.yaml greenmail sets no -Dgreenmail.startup.timeout');
  }
  return opt;
}

/** `-Dgreenmail.startup.timeout=<ms>`, as docker/compose.yaml's greenmail service sets it. */
export const GREENMAIL_STARTUP_OPT = composeGreenmailStartupOpt();
