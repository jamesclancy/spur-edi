// WP-908: the configuration promotion and partner onboarding pages. The CLI usage, the bundle file
// list, the guided flow's steps and the go-live checklist items are read from the code they
// describe (`apps/cli`, `packages/domain`, `apps/web`), so the pages cannot drift from it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUNDLE_FILES } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { buildSite } from '../src/site.ts';
import {
  codeBlocks,
  goLiveItems,
  leadingStrong,
  orderedItems,
  plainText,
  readConfigUsage,
  readFlowStepLabels,
  section,
  tableColumn,
  templatePattern,
} from './guide-sources.ts';

const guideDir = fileURLToPath(new URL('../../../docs/guide', import.meta.url));
const promotion = readFileSync(join(guideDir, 'promotion.md'), 'utf8');
const onboarding = readFileSync(join(guideDir, 'onboarding.md'), 'utf8');

describe('WP-908 configuration promotion page', () => {
  it('WP-908 AC1 the CLI usage block equals CONFIG_USAGE from apps/cli', () => {
    const usage = readConfigUsage();
    expect(usage).toContain('spur config pull');
    const blocks = codeBlocks(section(promotion, 'CLI usage')).filter((b) => b.lang === 'text');
    expect(blocks.map((b) => `${b.text}\n`)).toEqual([usage]);
  });

  it('WP-908 AC1 the bundle file list equals BUNDLE_FILES, in archive order', () => {
    const files = tableColumn(section(promotion, 'What a bundle holds'), 0);
    expect(files).toEqual([...Object.values(BUNDLE_FILES), 'manifest.json']);
  });

  it('WP-908 AC3 REQ-SEC-003 the page says bundles never carry secrets and an Admin sets them', () => {
    const never = plainText(section(promotion, 'What a bundle never holds'));
    expect(never).toMatch(/never carries a secret/);
    expect(never).toMatch(/must already exist in the target/);
    const after = plainText(section(promotion, 'After an import'));
    expect(after).toMatch(/An Admin sets/);
  });

  it('WP-908 deliverable 1 the page covers scope, the diff hash, the ambiguity check and exit codes', () => {
    const text = plainText(section(promotion, 'Configuration promotion'));
    for (const phrase of [
      'All configuration',
      'Chosen entities',
      'diff hash',
      'AMBIGUOUS_TRANSLATION',
      'SPUR_API_KEY',
      'Apply this diff',
      '--expect-hash',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
    const exits = tableColumn(section(promotion, 'Exit codes'), 0);
    expect(exits).toEqual(['0', '1', '2']);
  });
});

describe('WP-908 partner onboarding page', () => {
  it('WP-908 AC2 REQ-WEB-012 the guided flow steps are the flow labels in its fixed order', () => {
    const labels = readFlowStepLabels();
    expect(labels.length).toBe(6);
    const steps = orderedItems(section(onboarding, 'The steps the flow runs')).map(leadingStrong);
    expect(steps.length).toBe(labels.length);
    steps.forEach((step, i) => {
      expect(step, labels[i]).toMatch(templatePattern(labels[i] as string, true));
    });
  });

  it('WP-908 AC3 REQ-CH-004 clone and the flow never copy or store secrets; an Admin sets them', () => {
    const clone = plainText(section(onboarding, 'Clone an item'));
    expect(clone).toMatch(/never copies a secret/);
    const flow = plainText(section(onboarding, 'Secrets: the hand-off to an Admin'));
    expect(flow).toMatch(/never copies, asks for or stores a secret/);
    expect(flow).toMatch(/An Admin opens each channel/);
  });

  it('WP-908 AC4 REQ-WEB-013 the four go-live items are the console labels, each with its screen', () => {
    const items = goLiveItems();
    expect(items.map((i) => i.key)).toEqual([
      'channels',
      'inboundTranslated',
      'testExchanged',
      'testIndicatorOff',
    ]);
    const checklist = section(onboarding, 'Go-live checklist');
    expect(tableColumn(checklist, 0)).toEqual(items.map((i) => i.label));
    const screens = tableColumn(checklist, 2).join('\n');
    for (const item of items) {
      for (const link of item.links) {
        expect(screens, `${item.label}: ${link}`).toMatch(templatePattern(link));
      }
    }
  });

  it('WP-908 deliverable 2 archive and restore name the where-used list and Show archived', () => {
    const text = plainText(section(onboarding, 'Archive and restore'));
    for (const phrase of ['Where used', 'Show archived', 'Restore']) {
      expect(text, phrase).toContain(phrase);
    }
  });
});

describe('WP-908 AC5 examples and links', () => {
  /** Invented partner codes: the only ones the walkthrough may pull. */
  const INVENTED = ['HARBOUR-FOODS', 'PINEWOOD-TOOLS'];

  it('WP-908 AC5 the walkthrough uses only invented partner codes and example.com hosts', () => {
    const walkthrough = section(promotion, 'From test to production with the CLI');
    const commands = codeBlocks(walkthrough)
      .map((b) => b.text)
      .join('\n');
    for (const code of commands.matchAll(/--partner (\S+)/g)) {
      expect(INVENTED).toContain(code[1]);
    }
    for (const host of commands.matchAll(/https:\/\/([^/\s]+)/g)) {
      expect(host[1]).toMatch(/(^|\.)example\.com$/);
    }
  });

  it('WP-908 AC5 the guide builds with both pages and no broken link', () => {
    const site = buildSite(guideDir);
    expect(site.problems).toEqual([]);
    for (const page of ['promotion.md', 'onboarding.md']) {
      const entry = site.index.pages.find((p) => p.source === page);
      expect(entry?.title).toBeDefined();
      expect(site.files.get(entry?.path ?? '')).not.toContain('This page is planned');
    }
  });
});
