// Usage: node src/cli/schema-contract.ts   (the package's test:contract task)
// REQ-API-001 and WP-008 AC3, AC4:
//   1. the emitted SDL equals the committed apps/api/schema.graphql;
//   2. graphql-inspector finds no breaking change against the base branch
//      (SPUR_SCHEMA_BASE, default origin/main) that an approved CR does not allow.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  crFileName,
  isApprovedCr,
  schemaChangesSchema,
  unapprovedBreakingChanges,
} from '../schema-check.ts';
import { emitSdl } from '../sdl.ts';
import { CR_DIR, REPO_ROOT, SCHEMA_CHANGES_PATH, SCHEMA_GIT_PATH, SCHEMA_PATH } from './paths.ts';

const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

const git = (args: string[]) =>
  execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const committed = existsSync(SCHEMA_PATH) ? readFileSync(SCHEMA_PATH, 'utf8') : '';
if (committed !== emitSdl()) {
  fail(
    'apps/api/schema.graphql does not match the Pothos schema. Run `pnpm --filter @spur/graphql emit` and commit the result.',
  );
}

const base = process.env.SPUR_SCHEMA_BASE ?? 'origin/main';
try {
  git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
} catch {
  fail(`Base ref ${base} not found. Fetch it (git fetch origin main) or set SPUR_SCHEMA_BASE.`);
}

let baseSdl: string | undefined;
try {
  baseSdl = git(['show', `${base}:${SCHEMA_GIT_PATH}`]);
} catch {
  process.stdout.write(`No ${SCHEMA_GIT_PATH} on ${base} yet; nothing to diff against.\n`);
}

if (baseSdl !== undefined) {
  const allowed = schemaChangesSchema.parse(JSON.parse(readFileSync(SCHEMA_CHANGES_PATH, 'utf8')));
  const crFiles = readdirSync(CR_DIR);
  const isApproved = (cr: string) => {
    const name = crFileName(cr, crFiles);
    return name !== null && isApprovedCr(readFileSync(join(CR_DIR, name), 'utf8'));
  };
  const breaking = await unapprovedBreakingChanges(baseSdl, committed, allowed, isApproved);
  if (breaking.length > 0) {
    fail(
      [
        `Breaking schema changes against ${base} without an approved change request (REQ-API-001):`,
        ...breaking.map((c) => `  ${c.type} ${c.path}: ${c.message}`),
        'List each under an approved specs/cr/CR-xxx.md in apps/api/schema-changes.json.',
      ].join('\n'),
    );
  }
}

process.stdout.write('Schema contract checks passed.\n');
