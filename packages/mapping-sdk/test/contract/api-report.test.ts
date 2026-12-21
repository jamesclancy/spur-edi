// Section 17 contract layer (WP-007 AC3): index.d.ts must match etc/mapping-sdk.api.md.
// To accept an intended change, run `pnpm --filter @spur/mapping-sdk api:update`, commit the
// report, and cite the approved change request (index.d.ts is frozen after G0).
import { fileURLToPath } from 'node:url';
import {
  Extractor,
  ExtractorConfig,
  ExtractorLogLevel,
  type ExtractorResult,
} from '@microsoft/api-extractor';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));

function run(entry?: string): { result: ExtractorResult; messages: string[] } {
  const loaded = ExtractorConfig.loadFile(`${root}api-extractor.json`);
  if (entry) loaded.mainEntryPointFilePath = `${root}${entry}`;
  const config = ExtractorConfig.prepare({
    configObject: loaded,
    configObjectFullPath: `${root}api-extractor.json`,
    packageJsonFullPath: `${root}package.json`,
  });
  const messages: string[] = [];
  const result = Extractor.invoke(config, {
    localBuild: false,
    showVerboseMessages: false,
    messageCallback: (message) => {
      const level = message.logLevel;
      if (level === ExtractorLogLevel.Error || level === ExtractorLogLevel.Warning) {
        messages.push(message.text);
      }
    },
  });
  return { result, messages };
}

describe('mapping SDK API report', () => {
  it('section-17 AC3 index.d.ts matches the committed API report', () => {
    const { result, messages } = run();
    expect(messages).toEqual([]);
    expect(result.apiReportChanged).toBe(false);
    expect(result.succeeded).toBe(true);
  });

  it('section-17 AC3 an added member without a regenerated report fails the check', () => {
    const { result } = run('test/contract/fixtures/added.d.ts');
    expect(result.apiReportChanged).toBe(true);
    expect(result.succeeded).toBe(false);
  });
});
