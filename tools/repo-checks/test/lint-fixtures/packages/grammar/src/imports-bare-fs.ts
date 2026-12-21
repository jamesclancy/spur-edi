import { readFile } from 'fs/promises';

export const load = (path: string): Promise<string> => readFile(path, 'utf8');
