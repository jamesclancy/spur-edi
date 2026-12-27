import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import type { TwinSecret } from '../bindings.ts';
import { checkoutRoot, isInside } from '../paths.ts';
import { SetupError } from '../target.ts';

// Secret references of the target config (WP-608f deliverable 2, CR-065 section 5): a twin
// password comes from an environment variable or a file outside the runner's checkout and the
// scenario root, never from the config or a scenario. A failure names the field and the variable
// or "the file", never a value, a path or file contents.

/** `{ env: <NAME> }` or `{ file: <absolute path> }`. */
export type SecretRef = { env: string } | { file: string };

/** The largest secret file read. */
const MAX_BYTES = 64 * 1024;

/** The real path of `path`, or the path itself when it does not exist (yet). */
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * The secret behind `ref`, named `field` in messages. `checkout` is the runner's own (default its
 * checkout); the scenario root is given per scenario.
 */
export function secretFrom(
  field: string,
  ref: SecretRef,
  env: Readonly<Record<string, string | undefined>>,
  checkout?: string,
): TwinSecret {
  const fail = (why: string) => `${field}: ${why}`;
  const problem = (root: string): string | undefined => {
    if ('env' in ref) {
      const value = env[ref.env];
      return value === undefined || value === ''
        ? fail(`the variable ${ref.env} is not set`)
        : undefined;
    }
    const path = real(ref.file);
    if (isInside(real(checkout ?? checkoutRoot()), path, true)) {
      return fail("the file is inside the runner's checkout");
    }
    if (root !== '' && isInside(real(root), path, true)) {
      return fail('the file is inside the scenario root');
    }
    let size: number;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) return fail('the file is not a regular file');
      size = stat.size;
    } catch {
      return fail('the file cannot be read');
    }
    return size > MAX_BYTES ? fail('the file is larger than 64 KiB') : undefined;
  };
  return {
    problem,
    async resolve(root) {
      const why = problem(root);
      if (why !== undefined) throw new SetupError(why);
      if ('env' in ref) return env[ref.env] as string;
      let text: string;
      try {
        // Read through one descriptor, so the size check holds for what is read.
        const fd = openSync(real(ref.file), 'r');
        try {
          if (fstatSync(fd).size > MAX_BYTES) throw new Error('too large');
          const buffer = Buffer.alloc(MAX_BYTES + 1);
          const length = readSync(fd, buffer, 0, buffer.length, 0);
          if (length > MAX_BYTES) throw new Error('too large');
          text = buffer.subarray(0, length).toString('utf8');
        } finally {
          closeSync(fd);
        }
      } catch {
        throw new SetupError(fail('the file cannot be read'));
      }
      return text.replace(/\r?\n$/, '');
    },
  };
}
