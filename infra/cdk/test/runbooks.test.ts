import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

const runbookDir = fileURLToPath(new URL('../../../docs/runbooks/', import.meta.url));
/** The index; every other file in the folder is one alarm's runbook. */
const INDEX = 'README.md';

/**
 * What does not match between the alarms (by `spur:alarm-id`) and the runbook files: alarms
 * without a runbook, and runbooks that name no alarm.
 */
function runbookMismatches(
  alarmIds: readonly string[],
  files: readonly string[],
): { missingRunbooks: string[]; orphanRunbooks: string[] } {
  const ids = new Set(alarmIds);
  const named = new Set(files.filter((f) => f !== INDEX).map((f) => f.replace(/\.md$/, '')));
  return {
    missingRunbooks: [...ids].filter((id) => !named.has(id)).sort(),
    orphanRunbooks: [...named].filter((name) => !ids.has(name)).sort(),
  };
}

/** Every `spur:alarm-id` tag of the environment's alarms. */
function alarmIds(env: (typeof ENVIRONMENT_NAMES)[number]): string[] {
  const ids = new Set<string>();
  for (const template of Object.values(synthEnvironment(env).templates)) {
    for (const alarm of Object.values(template.findResources('AWS::CloudWatch::Alarm'))) {
      const tags = (alarm as { Properties: { Tags?: { Key: string; Value: string }[] } }).Properties
        .Tags;
      const id = tags?.find((t) => t.Key === 'spur:alarm-id')?.Value;
      if (id === undefined) throw new Error('an alarm has no spur:alarm-id tag');
      ids.add(id);
    }
  }
  return [...ids].sort();
}

const files = () => readdirSync(runbookDir).sort();

describe.each(ENVIRONMENT_NAMES)('runbooks (%s)', (env) => {
  it('section 16 AC4 every alarm has a runbook and every runbook belongs to an alarm', () => {
    const ids = alarmIds(env);
    expect(ids.length).toBeGreaterThan(0);
    expect(runbookMismatches(ids, files())).toEqual({ missingRunbooks: [], orphanRunbooks: [] });
  });
});

describe('runbook contents', () => {
  const runbooks = () => files().filter((f) => f !== INDEX);

  it('section 16 AC4 REQ-CON-008 each runbook names its alarm and has the required sections', () => {
    for (const file of runbooks()) {
      const text = readFileSync(`${runbookDir}${file}`, 'utf8');
      const id = file.replace(/\.md$/, '');
      expect({ file, names: text.includes(`\`spur:alarm-id\` = \`${id}\``) }).toEqual({
        file,
        names: true,
      });
      for (const heading of [
        'What it means',
        'First checks',
        'Likely causes',
        'Actions',
        'Escalate',
      ]) {
        expect({ file, heading, found: text.includes(`## ${heading}`) }).toEqual({
          file,
          heading,
          found: true,
        });
      }
      // Log queries filter on the correlation fields, never on payload content.
      expect({ file, correlation: /tenantId|runId|artifactId|traceId/.test(text) }).toEqual({
        file,
        correlation: true,
      });
    }
  });

  it('section 16 AC4 the index links every runbook', () => {
    const index = readFileSync(`${runbookDir}${INDEX}`, 'utf8');
    for (const file of runbooks())
      expect({ file, linked: index.includes(`(${file})`) }).toEqual({ file, linked: true });
  });
});

describe('the runbook check itself', () => {
  it('section 16 AC4 fails when an alarm has no runbook or a runbook has no alarm', () => {
    expect(runbookMismatches(['a', 'b'], ['README.md', 'a.md', 'c.md'])).toEqual({
      missingRunbooks: ['b'],
      orphanRunbooks: ['c'],
    });
    expect(runbookMismatches(['a'], ['README.md', 'a.md'])).toEqual({
      missingRunbooks: [],
      orphanRunbooks: [],
    });
  });
});
