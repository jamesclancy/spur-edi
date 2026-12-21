import { createHash } from 'node:crypto';

export const digest = (value: string): string => createHash('sha1').update(value).digest('hex');
