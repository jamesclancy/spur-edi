import { defineHook, defineMapping } from './define.ts';
import { runScript, type SdkHost } from './run.ts';

// Entry of the sandbox prelude bundle (`@spur/mapping-sdk/sandbox-prelude`), evaluated once per
// context after the bridge and before the mapping or hook bundle (packages/script-runtime/README.md).

const g = globalThis as unknown as {
  __spurHost: SdkHost;
  __spurSdk: unknown;
  __spurPrelude: unknown;
};
const host = g.__spurHost;
g.__spurSdk = Object.freeze({ defineMapping, defineHook });
g.__spurPrelude = Object.freeze({
  run: (exported: unknown, inputJson: string): string => runScript(exported, inputJson, host),
});
