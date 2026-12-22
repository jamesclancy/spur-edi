'use client';
// Monaco's worker factory, shared by every editor so loading one never breaks another (ADR-009).
// Workers are bundled locally; nothing loads from a CDN.
self.MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    if (label === 'yaml') {
      return new Worker(new URL('./grammars/yaml.worker.ts', import.meta.url), { type: 'module' });
    }
    if (label === 'typescript' || label === 'javascript') {
      return new Worker(new URL('./mappings/ts.worker.ts', import.meta.url), { type: 'module' });
    }
    return new Worker(new URL('./grammars/editor.worker.ts', import.meta.url), { type: 'module' });
  },
};
