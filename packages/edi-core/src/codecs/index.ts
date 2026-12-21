import { CodecRegistry } from '../codec.ts';
import { csvCodec } from './csv/index.ts';
import { edifactCodec } from './edifact/index.ts';
import { fixedCodec } from './fixed/index.ts';
import { jsonCodec } from './json/index.ts';
import { xmlCodec } from './xml/index.ts';

export * from './csv/index.ts';
export * from './edifact/index.ts';
export * from './fixed/index.ts';
export * from './json/index.ts';
export * from './xml/index.ts';

/** A registry holding every codec shipped in edi-core. */
export function createCodecRegistry(): CodecRegistry {
  return new CodecRegistry()
    .register(jsonCodec)
    .register(csvCodec)
    .register(fixedCodec)
    .register(xmlCodec)
    .register(edifactCodec);
}
