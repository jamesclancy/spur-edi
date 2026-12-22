import type { MappingDef } from '../../index.js';
import { defineMapping } from './define.ts';
import { runMapping, type SdkHost } from './run.ts';

// Entry of the sandbox prelude bundle (`@spur/mapping-sdk/sandbox-prelude`), evaluated once per
// context after the bridge and before the mapping bundle (packages/script-runtime/README.md).

const g = globalThis as unknown as {
  __spurHost: SdkHost;
  __spurSdk: unknown;
  __spurPrelude: unknown;
};
const host = g.__spurHost;
g.__spurSdk = Object.freeze({ defineMapping });
g.__spurPrelude = Object.freeze({
  run: (mapping: MappingDef, inputJson: string): string => runMapping(mapping, inputJson, host),
});
