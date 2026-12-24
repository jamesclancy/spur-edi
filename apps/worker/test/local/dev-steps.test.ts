import { describe, expect, it } from 'vitest';
import { devSetupSteps } from '../../src/local/dev-env.ts';

describe('devSetupSteps (WP-310, REQ-ARC-005)', () => {
  it.each(['full', 'lite'] as const)(
    'REQ-ARC-005 pnpm dev (%s) migrates with `migrate up`, the subcommand the db CLI requires',
    (mode) => {
      const migrate = devSetupSteps(mode).filter(
        ([command, args]) => command === 'pnpm' && args.includes('migrate'),
      );
      expect(migrate).toEqual([['pnpm', ['--filter', '@spur/db', 'migrate', 'up']]]);
    },
  );

  it('REQ-ARC-005 pnpm dev starts the services, builds, migrates before seeding, then runs codegen', () => {
    const names = devSetupSteps('full').map(([, args]) => args.find((a) => !a.startsWith('-')));
    expect(names).toEqual([
      'stack:up',
      'stack:health',
      'exec',
      '@spur/db',
      '@spur/db',
      'apps/worker/src/cli/dev-seed.ts',
      '@spur/web',
    ]);
    const seedIndex = devSetupSteps('full').findIndex(([, args]) => args.includes('seed'));
    const migrateIndex = devSetupSteps('full').findIndex(([, args]) => args.includes('migrate'));
    expect(migrateIndex).toBeLessThan(seedIndex);
  });

  it('REQ-ARC-005 pnpm dev:lite starts and checks PostgreSQL only', () => {
    const [up, health] = devSetupSteps('lite');
    expect(up).toEqual(['pnpm', ['stack:up', 'postgres']]);
    expect(health).toEqual(['pnpm', ['stack:health', '--only', 'postgres']]);
  });
});
