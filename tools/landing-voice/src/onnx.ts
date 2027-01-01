// The ONNX Runtime adapter: the one file that loads onnxruntime-web (WebAssembly, single thread, in
// Node). Covered by the slow synthesis test when the voice cache is filled, not by unit tests.
import { createRequire } from 'node:module';
import type { Feed, Session } from './voices.ts';

type Ort = typeof import('onnxruntime-web');

let runtime: Promise<Ort> | undefined;

async function ort(): Promise<Ort> {
  runtime ??= import('onnxruntime-web').then((mod) => {
    mod.env.wasm.numThreads = 1;
    mod.env.logLevel = 'error';
    return mod;
  });
  return runtime;
}

/** The runtime's name and version, for the manifest. */
export function runtimeVersion(): string {
  const require = createRequire(import.meta.url);
  const pkg = require('onnxruntime-web/package.json') as { version: string };
  return `onnxruntime-web ${pkg.version}`;
}

/** A session over a model's bytes that returns its first output as float32 samples. */
export async function openSession(model: Uint8Array): Promise<Session> {
  const mod = await ort();
  const session = await mod.InferenceSession.create(model);
  const output = session.outputNames[0] ?? '';
  return {
    async run(feed: Feed) {
      const tensors = Object.fromEntries(
        Object.entries(feed).map(([name, t]) => [name, new mod.Tensor(t.type, t.data, t.dims)]),
      );
      const result = await session.run(tensors);
      const data = result[output]?.data;
      if (!(data instanceof Float32Array)) throw new Error(`the model gave no float32 ${output}`);
      return data;
    },
  };
}
