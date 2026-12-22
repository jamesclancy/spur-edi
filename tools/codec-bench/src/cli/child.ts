// Child process entry of the codec benchmark: `node child.ts <spec JSON>`; prints one result as
// JSON on stdout, or the error on stderr with exit code 1.
import { childSpecSchema, runChild } from '../child.ts';

try {
  const spec = childSpecSchema.parse(JSON.parse(process.argv[2] ?? ''));
  process.stdout.write(JSON.stringify(runChild(spec)));
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
}
