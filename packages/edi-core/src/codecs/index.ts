import { CodecRegistry } from '../codec.ts';
import { csvCodec } from './csv/index.ts';
import { edifactCodec } from './edifact/index.ts';
import { fixedCodec } from './fixed/index.ts';
import { idocCodec } from './idoc/index.ts';
import { jsonCodec } from './json/index.ts';
import { templateCodec } from './template/index.ts';
import { tradacomsCodec } from './tradacoms/index.ts';
import { x12Codec } from './x12/index.ts';
import { xlsxCodec } from './xlsx/index.ts';
import { xmlCodec } from './xml/index.ts';

export * from './csv/index.ts';
export * from './edifact/index.ts';
export * from './fixed/index.ts';
export * from './idoc/index.ts';
export { IssueLog, MAX_CODEC_ISSUES } from './issue-log.ts';
export * from './json/index.ts';
export * from './template/index.ts';
export * from './tradacoms/index.ts';
export * from './x12/index.ts';
export * from './xlsx/index.ts';
export * from './xml/index.ts';

/** A registry holding every codec shipped in edi-core. */
export function createCodecRegistry(): CodecRegistry {
  return new CodecRegistry()
    .register(jsonCodec)
    .register(csvCodec)
    .register(fixedCodec)
    .register(x12Codec)
    .register(xmlCodec)
    .register(edifactCodec)
    .register(idocCodec)
    .register(tradacomsCodec)
    .register(xlsxCodec)
    .register(templateCodec);
}
