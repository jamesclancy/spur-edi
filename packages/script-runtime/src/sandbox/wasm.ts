import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

// REQ-SCR-002, ADR-004: quickjs-emscripten, asyncify release variant. The WebAssembly binary is
// compiled once per process and the compiled module is shared with every session's worker thread,
// which instantiates its own copy (worker.ts). A worker that is terminated (Q-237) never takes
// another session's instance with it.

// @types/node declares the WebAssembly types but not the global value.
const wasm = (
  globalThis as unknown as {
    WebAssembly: { compile(bytes: Uint8Array): Promise<WebAssembly.Module> };
  }
).WebAssembly;

let compiled: Promise<WebAssembly.Module> | undefined;

/** The process-wide compiled QuickJS binary; workers receive it through `workerData`. */
export function compiledQuickJs(): Promise<WebAssembly.Module> {
  if (compiled === undefined) {
    const fromQuickJs = createRequire(createRequire(import.meta.url).resolve('quickjs-emscripten'));
    const path = fromQuickJs.resolve('@jitl/quickjs-wasmfile-release-asyncify/wasm');
    compiled = readFile(path).then((bytes) => wasm.compile(bytes));
    compiled.catch(() => {
      compiled = undefined;
    });
  }
  return compiled;
}
