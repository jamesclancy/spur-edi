import { createConnection } from 'node:net';

export const connect = (port: number): unknown => createConnection(port);
