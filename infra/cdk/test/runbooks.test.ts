import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

const runbookDir = fileURLToPath(new URL('../../../docs/runbooks/', import.meta.url));
/** The index; every other file in the folder is a runbook. */
const INDEX = 'README.md';

/**
 * Runbooks that belong to no alarm: operator procedures that work packages place here. Each
 * names why. A listed file may not exist yet (its work package has not merged); once it exists,
 * the index's "Operational runbooks" section must link it. Any other file must be an alarm's.
 */
const NON_ALARM_RUNBOOKS: Readonly<Record<string, string>> = {
  'deploy.md': 'WP-606: the tag-to-staging-to-prod deploy and migrate procedure',
  'g6-verification.md': 'WP-608c: the G6 checklist of steps that need a real account (Q-690)',
  'g7-verification.md': 'WP-838: the G7 steps a person runs, on staging and outside CI',
  'g8-verification.md': 'WP-911: the G8 steps a person runs, the timed tutorial among them',
  'g9-verification.md': 'WP-1005: the G9 steps a person runs on the public landing page',
  'control-number-gaps.md': 'WP-715: finding and closing gaps in partner control numbers',
};

/**
 * Alarm ids of features that are off in every committed environment, so no committed synth has
 * their alarms; each names the test that synthesizes them with the feature on.
 */
const OPTIONAL_ALARM_IDS: Readonly<Record<string, string>> = {
  'mcp-server': 'WP-820: the hosted MCP server, off by default (Q-956); test/mcp.test.ts',
};

/**
 * What does not match between the alarms (by `spur:alarm-id`) and the runbook files: alarms
 * without a runbook, and files that are neither an alarm's runbook nor on the allow-list.
 */
function runbookMismatches(
  alarmIds: readonly string[],
  files: readonly string[],
): { missingRunbooks: string[]; orphanRunbooks: string[] } {
  const ids = new Set(alarmIds);
  const named = new Set(
    files
      .filter((f) => f !== INDEX && NON_ALARM_RUNBOOKS[f] === undefined)
      .map((f) => f.replace(/\.md$/, '')),
  );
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
const index = () => readFileSync(`${runbookDir}${INDEX}`, 'utf8');
/** The index's "Operational runbooks" section, up to the next heading of its level. */
const operationalSection = (text: string): string =>
  /^## Operational runbooks\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1] ?? '';

describe.each(ENVIRONMENT_NAMES)('runbooks (%s)', (env) => {
  it('section 16 AC4 every alarm has a runbook and every runbook belongs to an alarm', () => {
    const ids = alarmIds(env);
    expect(ids.length).toBeGreaterThan(0);
    const all = [...ids, ...Object.keys(OPTIONAL_ALARM_IDS)];
    expect(runbookMismatches(all, files())).toEqual({ missingRunbooks: [], orphanRunbooks: [] });
  });
});

describe('runbook contents', () => {
  const alarmRunbooks = () =>
    files().filter((f) => f !== INDEX && NON_ALARM_RUNBOOKS[f] === undefined);

  it('section 16 AC4 REQ-CON-008 each alarm runbook names its alarm and has the required sections', () => {
    for (const file of alarmRunbooks()) {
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

  it('section 16 AC4 the index links every alarm runbook', () => {
    for (const file of alarmRunbooks()) {
      expect({ file, linked: index().includes(`(${file})`) }).toEqual({ file, linked: true });
    }
  });

  it('section 16 AC4 each listed non-alarm runbook that exists is linked under Operational runbooks', () => {
    const section = operationalSection(index());
    for (const file of files().filter((f) => NON_ALARM_RUNBOOKS[f] !== undefined)) {
      expect({ file, linked: section.includes(`(${file})`) }).toEqual({ file, linked: true });
    }
  });
});

describe('the runbook check itself', () => {
  it('section 16 AC4 fails when an alarm has no runbook or a file is neither an alarm runbook nor listed', () => {
    expect(runbookMismatches(['a', 'b'], ['README.md', 'a.md', 'c.md'])).toEqual({
      missingRunbooks: ['b'],
      orphanRunbooks: ['c'],
    });
    expect(runbookMismatches(['a'], ['README.md', 'a.md', 'deploy.md'])).toEqual({
      missingRunbooks: [],
      orphanRunbooks: [],
    });
    // A listed file that does not exist yet changes nothing.
    expect(runbookMismatches(['a'], ['README.md', 'a.md'])).toEqual({
      missingRunbooks: [],
      orphanRunbooks: [],
    });
  });

  it('section 16 AC4 the Operational runbooks section is found up to the next heading', () => {
    const text = '# R\n\n## Operational runbooks\n\n- [d](deploy.md)\n\n## Log queries\n\n(x.md)\n';
    expect(operationalSection(text)).toContain('(deploy.md)');
    expect(operationalSection(text)).not.toContain('(x.md)');
    expect(operationalSection('# R\n\n- [d](deploy.md)\n')).toBe('');
  });
});
