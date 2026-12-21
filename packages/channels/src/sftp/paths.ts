import { posix } from 'node:path';

/** Remote path of a name inside a folder; SFTP paths are POSIX paths. */
export const remoteJoin = (folder: string, name: string): string => posix.join(folder, name);
