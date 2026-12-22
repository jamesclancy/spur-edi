import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import {
  newQuickJSAsyncWASMModule,
  newVariant,
  type QuickJSAsyncWASMModule,
  RELEASE_ASYNC,
} from 'quickjs-emscripten';

// REQ-SCR-002, ADR-004: quickjs-emscripten, asyncify release variant. The WebAssembly binary is
// compiled once per process; each session instantiates its own copy (about 1 ms), so a session
// whose instance must be thrown away (a host stack overflow inside the WASM, see runtime.ts and Q-235)
// never takes another session's runtime with it, and asyncify suspensions never interleave.

// @types/node declares the WebAssembly types but not the global value.
const wasm = (
  globalThis as unknown as {
    WebAssembly: { compile(bytes: Uint8Array): Promise<WebAssembly.Module> };
  }
).WebAssembly;

let compiled: Promise<WebAssembly.Module> | undefined;

function compileOnce(): Promise<WebAssembly.Module> {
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

/** A fresh QuickJS asyncify module instance over the process-wide compiled binary. */
export async function instantiateQuickJs(): Promise<QuickJSAsyncWASMModule> {
  const wasmModule = await compileOnce();
  return newQuickJSAsyncWASMModule(newVariant(RELEASE_ASYNC, { wasmModule }));
}
