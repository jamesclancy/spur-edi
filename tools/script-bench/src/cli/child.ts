// Child process entry of the script benchmark: `node child.ts <config JSON>`; prints the result as
// JSON on stdout, or the error on stderr with exit code 1.
import { measure } from '../measure.ts';
import { benchConfigSchema } from '../schema.ts';

try {
  const config = benchConfigSchema.parse(JSON.parse(process.argv[2] ?? ''));
  process.stdout.write(JSON.stringify(await measure(config)));
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
}
