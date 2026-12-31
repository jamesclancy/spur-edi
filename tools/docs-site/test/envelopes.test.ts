// WP-906: the envelope and acknowledgement pages of the user guide. Each envelope example is
// written again here by the real writers of packages/edi-core from the profile the page shows,
// and must equal the page byte for byte. The other tests hold the pages to the code: limits,
// counter keys and merge caps come from packages/domain, field mentions link the generated
// reference, and no X12 transaction set or UNECE directory content appears.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_ACK_SLA_MINUTES,
  EDIFACT_CONTROL_NUMBER_MAX,
  MAX_MERGE_BYTES,
  MAX_MERGE_DOCUMENTS,
  MAX_MERGE_WINDOW_SECONDS,
  X12_CONTROL_NUMBER_MAX,
  X12_FUNCTIONAL_IDS,
} from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { buildSite } from '../src/site.ts';
import {
  codeBlocks,
  type Example,
  edifactGrammar,
  examples,
  GUIDE_DIR,
  prose,
  readBackIssues,
  resolvedSettings,
  segmentIds,
  writeEdifactExample,
  writeX12Example,
  x12Grammar,
} from './envelopes/examples.ts';

const read = (page: string) => readFileSync(join(GUIDE_DIR, page), 'utf8');
const envelopes = read('envelopes.md');
const acks = read('acknowledgements.md');
const found = examples(envelopes);
const example = (name: string): Example => {
  const e = found.get(name);
  if (e === undefined) throw new Error(`envelopes.md has no example ${name}`);
  return e;
};

/** Text with line breaks and repeated spaces folded, so a phrase may wrap across lines. */
const flat = (text: string) => text.replace(/\s+/g, ' ');

describe('WP-906 envelope examples', () => {
  it('WP-906 AC1 REQ-ENV-001 REQ-ENV-005 the X12 example equals writeX12Interchange output for its profile', () => {
    const x12 = example('x12');
    expect(x12.layers.map((l) => l.name)).toEqual(['tenant', 'leg', 'partner']);
    const { text, issues } = writeX12Example(x12);
    expect(issues).toEqual([]);
    expect(x12.output).toBe(text);
    expect(readBackIssues(text, x12Grammar)).toEqual([]);
  });

  it('WP-906 AC1 REQ-ENV-002 REQ-ENV-005 the EDIFACT example equals writeEdifactInterchange output for its profile', () => {
    const edifact = example('edifact');
    expect(edifact.layers.map((l) => l.name)).toEqual(['tenant', 'partner']);
    const { text, issues } = writeEdifactExample(edifact);
    expect(issues).toEqual([]);
    expect(edifact.output).toBe(text);
    expect(readBackIssues(text, edifactGrammar)).toEqual([]);
  });

  it('WP-906 AC1 the segment-per-line view of each example is the same interchange', () => {
    for (const e of found.values()) {
      expect(e.lines, e.name).toBeDefined();
      expect(e.lines?.split('\n').join(''), e.name).toBe(e.output);
      expect(e.lines?.split('\n').length, e.name).toBeGreaterThan(5);
    }
  });

  it('WP-906 AC2 REQ-ENV-005 the partner layer alone is incomplete; the layers below complete it', () => {
    for (const e of found.values()) {
      const top = e.layers.at(-1);
      expect(
        () => resolvedSettings({ ...e, layers: top === undefined ? [] : [top] }),
        e.name,
      ).toThrow();
      expect(() => resolvedSettings(e), e.name).not.toThrow();
    }
  });

  it('WP-906 AC2 REQ-ENV-005 a key a higher layer sets wins, and a nested object is replaced whole', () => {
    const x12 = example('x12');
    const resolved = resolvedSettings(x12);
    const partner = x12.layers.at(-1)?.settings as Record<string, unknown>;
    for (const [key, value] of Object.entries(partner)) {
      expect((resolved as Record<string, unknown>)[key], key).toEqual(value);
    }
    const withSeparators = {
      ...x12,
      layers: [
        ...x12.layers.slice(0, -1),
        {
          name: 'partner',
          settings: { ...partner, separators: { element: '|', component: '>', segment: '\n' } },
        },
      ],
    };
    expect(resolvedSettings(withSeparators)).toMatchObject({
      separators: { element: '|', component: '>', segment: '\n' },
    });
  });
});

describe('WP-906 envelope settings and control numbers', () => {
  const text = flat(prose(envelopes));

  it('WP-906 AC2 REQ-ENV-003 the page names every counter key', () => {
    const keys = [
      'ctl:x12:isa:<partnerId>',
      'ctl:x12:gs:<partnerId>',
      'ctl:x12:st:<partnerId>',
      'ctl:edifact:unb:<partnerId>',
      'ctl:edifact:unh:<partnerId>',
      'ctl:tradacoms:transmission:<partnerId>',
      'ctl:idoc:document:<partnerId>',
    ];
    for (const key of keys) expect(text, key).toContain(`\`${key}\``);
  });

  it('WP-906 AC2 REQ-ENV-003 the limits the page states are the ones in packages/domain', () => {
    expect(text).toContain(`\`${X12_CONTROL_NUMBER_MAX}\``);
    expect(text).toContain(`\`${EDIFACT_CONTROL_NUMBER_MAX}\``);
    expect(text).toContain('nine digits');
  });

  it('WP-906 AC2 REQ-ENV-001 the page lists every derived GS01', () => {
    for (const [set, id] of Object.entries(X12_FUNCTIONAL_IDS)) {
      expect(text, set).toMatch(new RegExp(`${set}[^|]*\\| ${id} \\|`));
    }
  });

  it('WP-906 deliverable 1 section 8 the merge caps and window limit are the ones in packages/domain', () => {
    expect(text).toContain(`${MAX_MERGE_DOCUMENTS.toLocaleString('en-US')} documents`);
    expect(text).toContain(`${MAX_MERGE_BYTES / 1024 / 1024} MB`);
    expect(text).toContain(`${MAX_MERGE_WINDOW_SECONDS.toLocaleString('en-US')} seconds`);
    for (const kind of ['none', 'per-run', 'window']) expect(text, kind).toContain(`\`${kind}\``);
    expect(text).toContain('`FILE_TOO_LARGE`');
  });
});

describe('WP-906 acknowledgements', () => {
  const text = flat(prose(acks));

  it('WP-906 AC3 REQ-ACK-004 the page says when ack_due_at is set and when it is not', () => {
    expect(text).toContain('`ack_due_at`');
    expect(text).toContain(`${DEFAULT_ACK_SLA_MINUTES / 60} hours`);
    expect(text).toMatch(/only for X12 and EDIFACT files/);
    expect(text).toMatch(/never for a file that is itself an acknowledgement/);
    expect(text).toMatch(/TRADACOMS, IDoc and every other format/);
    expect(text).toContain('`overdue`');
    expect(text).toContain('`ACK_OVERDUE`');
  });

  it('WP-906 AC3 REQ-ACK-003 the page says an unmatched acknowledgement ends ok without translation', () => {
    expect(text).toMatch(/no translation rule matches[^.]*ends `ok`[^.]*without translation/);
    for (const state of ['accepted', 'partial', 'rejected'])
      expect(text, state).toContain(`\`${state}\``);
    expect(text).toContain('`ACK_REJECTED`');
  });

  it('WP-906 deliverable 2 REQ-ACK-001 REQ-ACK-005 the page names what Spur generates and MDNs', () => {
    for (const name of ['997', '999', 'TA1', 'CONTRL', 'MDN']) expect(text, name).toContain(name);
  });
});

describe('WP-906 clean room', () => {
  const pages = { 'envelopes.md': envelopes, 'acknowledgements.md': acks };

  it('WP-906 AC4 ADR-012 Q-1095 Q-1125 no transaction set or CONTRL segment layout appears', () => {
    // Segment tags of acknowledgement and transaction set bodies; the pages may name a document
    // (997, TA1, CONTRL) but never show its segments.
    const forbidden =
      /\b(AK[1-9]|IK[3-5]|UCI|UCM|UCS|UCD|UCF|BEG|PO1|BIG|BSN|CTT|N1|REF|DTM|BGM|NAD|LIN|QTY)\b|TA1[*+~]/;
    for (const [page, markdown] of Object.entries(pages)) {
      expect(markdown, page).not.toMatch(forbidden);
    }
  });

  it('WP-906 AC4 Q-1125 the examples hold envelope segments around the invented demo order only', () => {
    const x12 = example('x12');
    expect(
      segmentIds(x12.output, '~', '*').filter(
        (id) => !['ISA', 'GS', 'GE', 'IEA', 'ST', 'SE'].includes(id),
      ),
    ).toEqual(['ZHD', 'ZLN', 'ZTT']);
    expect(x12.output).toContain('ST*ZZ1*');
    const edifact = example('edifact');
    const ids = segmentIds(edifact.output, "'", '+');
    expect(ids.filter((id) => !['UNA', 'UNB', 'UNH', 'UNT', 'UNZ'].includes(id))).toEqual([
      'ZHD',
      'ZLN',
      'ZTT',
    ]);
    expect(ids.slice(0, 3)).toEqual(['UNA', 'UNB', 'UNH']);
    expect(edifact.output).toContain('+ZZDEMO:1:1:ZZ');
  });

  it('WP-906 AC4 the only code blocks of the envelope page are the examples', () => {
    for (const block of codeBlocks(envelopes)) {
      expect(block.info, `line ${block.line}`).toMatch(/^example=/);
    }
    expect(codeBlocks(acks).filter((b) => /ISA|UNB|UNH/.test(b.text))).toEqual([]);
  });
});

describe('WP-906 links to the generated reference', () => {
  /** Field paths of a generated reference page, with their anchors. */
  const fieldsOf = (page: string): Map<string, Set<string>> => {
    const fields = new Map<string, Set<string>>();
    for (const m of read(page).matchAll(/\{#([^}]+)\} `([^`]+)`/g)) {
      const [, anchor, path] = m as unknown as [string, string, string];
      const set = fields.get(path) ?? new Set<string>();
      set.add(anchor);
      fields.set(path, set);
    }
    return fields;
  };
  const envelopeFields = fieldsOf('reference/envelopes.md');
  const attributeFields = fieldsOf('reference/partner-attributes.md');
  const linked = /\[`([^`]+)`\]\(reference\/(envelopes|partner-attributes)\.md#([^)]+)\)/g;

  it('WP-906 AC5 every settings field the pages mention links its reference anchor', () => {
    for (const [page, markdown] of Object.entries({
      'envelopes.md': envelopes,
      'acknowledgements.md': acks,
    })) {
      const text = prose(markdown);
      let links = 0;
      for (const m of text.matchAll(linked)) {
        const [, path, target, anchor] = m as unknown as [string, string, string, string];
        const fields = target === 'envelopes' ? envelopeFields : attributeFields;
        expect(fields.get(path), `${page}: ${path}`).toBeDefined();
        expect([...(fields.get(path) ?? [])], `${page}: ${path} -> #${anchor}`).toContain(anchor);
        links++;
      }
      expect(links, page).toBeGreaterThan(5);
      const unlinked = [...text.replace(linked, '').matchAll(/`([^`]+)`/g)]
        .map((m) => m[1] as string)
        .filter((code) => envelopeFields.has(code) || attributeFields.has(code));
      expect(unlinked, page).toEqual([]);
    }
  });

  it('WP-906 AC5 the guide builds with no link problems', () => {
    const site = buildSite(GUIDE_DIR);
    expect(site.problems).toEqual([]);
  });
});
