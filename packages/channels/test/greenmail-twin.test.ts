import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GREENMAIL_STARTUP_OPT } from './greenmail-twin.ts';

describe('GreenMail Testcontainers options (WP-853b)', () => {
  it('AC1 WP-853 the startup timeout comes from docker/compose.yaml and is at least 30 s', () => {
    const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
    expect(GREENMAIL_STARTUP_OPT).toMatch(/^-Dgreenmail\.startup\.timeout=\d+$/);
    expect(compose).toContain(GREENMAIL_STARTUP_OPT);
    expect(Number(GREENMAIL_STARTUP_OPT.split('=')[1])).toBeGreaterThanOrEqual(30_000);
  });
});
