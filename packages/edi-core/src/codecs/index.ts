import { CodecRegistry } from '../codec.ts';
import { jsonCodec } from './json/index.ts';
import { x12Codec } from './x12/index.ts';

export * from './json/index.ts';
export * from './x12/index.ts';

/** A registry holding every codec shipped in edi-core. */
export function createCodecRegistry(): CodecRegistry {
  return new CodecRegistry().register(jsonCodec).register(x12Codec);
}
