import { CodecRegistry } from '../codec.ts';
import { csvCodec } from './csv/index.ts';
import { jsonCodec } from './json/index.ts';

export * from './csv/index.ts';
export * from './json/index.ts';

/** A registry holding every codec shipped in edi-core. */
export function createCodecRegistry(): CodecRegistry {
  return new CodecRegistry().register(jsonCodec).register(csvCodec);
}
