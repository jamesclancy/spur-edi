import { CodecRegistry } from '../codec.ts';
import { jsonCodec } from './json/index.ts';
import { xmlCodec } from './xml/index.ts';

export * from './json/index.ts';
export * from './xml/index.ts';

/** A registry holding every codec shipped in edi-core. */
export function createCodecRegistry(): CodecRegistry {
  return new CodecRegistry().register(jsonCodec).register(xmlCodec);
}
