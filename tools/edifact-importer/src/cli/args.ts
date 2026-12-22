import { parseArgs } from 'node:util';

/** pnpm passes a literal `--` through to the script; drop it before parsing. */
export function cliArgs<T extends Record<string, { type: 'string' | 'boolean' }>>(options: T) {
  const args = process.argv.slice(2).filter((a, i) => !(i === 0 && a === '--'));
  return parseArgs({ args, options, strict: true }).values;
}
