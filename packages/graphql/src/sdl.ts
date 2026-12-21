import { printSchema } from 'graphql';
import { schema } from './schema/index.ts';

/** The schema as SDL, exactly as committed to apps/api/schema.graphql. */
export function emitSdl(): string {
  return `${printSchema(schema)}\n`;
}
