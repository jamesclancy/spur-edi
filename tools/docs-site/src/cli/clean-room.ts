// Usage: pnpm --filter @spur/docs-site clean-room
// Runs the clean-room scan (WP-911) over the guide, the starter kit and the EDIFACT import
// fixtures, and prints each finding as file:line: text: reason. `pnpm verify` runs the same scan
// through test/clean-room.test.ts; this command is for a quick look while editing.
import { fileURLToPath } from 'node:url';
import { formatFinding, scanCleanRoom } from '../clean-room.ts';

const result = scanCleanRoom(fileURLToPath(new URL('../../../../', import.meta.url)));
for (const problem of result.problems) process.stderr.write(`${problem}\n`);
for (const finding of result.findings) process.stderr.write(`${formatFinding(finding)}\n`);
if (result.problems.length > 0 || result.findings.length > 0) process.exitCode = 1;
else process.stdout.write(`clean-room: ${result.files.length} files, no findings\n`);
