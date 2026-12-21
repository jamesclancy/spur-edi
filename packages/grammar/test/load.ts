// Reads test fixtures through Vite's import.meta.glob, so tests need no Node I/O module.
declare global {
  interface ImportMeta {
    glob(
      pattern: string | string[],
      options: { query: '?raw'; import: 'default'; eager: true },
    ): Record<string, string>;
  }
}

export const invalidFixtures = import.meta.glob('./fixtures/invalid/*', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const validFiles = import.meta.glob('./fixtures/valid/*.{yaml,json}', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const sources = import.meta.glob('../src/**/*.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export function file(files: Record<string, string>, name: string): string {
  const entry = Object.entries(files).find(([path]) => path.endsWith(`/${name}`));
  if (entry === undefined) throw new Error(`missing fixture ${name}`);
  return entry[1];
}

/** The sample grammars of packages/grammar-packs (AC4). */
export const sampleFiles = import.meta.glob('../../grammar-packs/samples/**/*.sample.{yaml,json}', {
  query: '?raw',
  import: 'default',
  eager: true,
});
