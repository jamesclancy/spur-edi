import { execFileSync } from 'node:child_process';

export const run = (cmd: string): string => execFileSync(cmd).toString();
