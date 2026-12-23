import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createCodecRegistry, parseEdifactInterchange, serializeDocument } from '@spur/edi-core';
import { type Field, grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';

const read = (name: string): string =>
  readFileSync(new URL(`../edifact/CONTRL/${name}`, import.meta.url), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const doc = parseGrammar(read('CONTRL.json'), 'json');

describe('CONTRL grammar (WP-308)', () => {
  it('AC7 REQ-GRM-001 Q-258 validates, loads and matches its manifest', () => {
    expect(loadGrammar('edifact/CONTRL@1', grammarSource([doc])).compiled).toBeDefined();
    expect(manifest.messages).toEqual([doc.messageType]);
    expect(manifest.files).toEqual([
      {
        path: 'CONTRL.json',
        sha256: createHash('sha256').update(read('CONTRL.json')).digest('hex'),
      },
    ]);
    expect(manifest.source.document).toBe('TRADE/WP.4/R.1186 (1996)');
  });

  it('AC7 REQ-GRM-015 every segment, element and component has a name and a description', () => {
    const records = Object.entries(doc.records ?? {});
    expect(records.map(([id]) => id)).toEqual(['UNH', 'UCI', 'UCF', 'UCM', 'UCS', 'UCD', 'UNT']);
    const fields = records.flatMap(([, r]) => r.fields ?? []);
    const all: Field[] = fields.flatMap((f) => [f, ...(f.composite ?? [])]);
    for (const item of [doc, ...records.map(([, r]) => r), ...all]) {
      expect(item.title, JSON.stringify(item)).toBeTruthy();
      expect(item.description, JSON.stringify(item)).toBeTruthy();
    }
  });

  it('AC7 Q-258 a CONTRL with functional groups round-trips through the codec', () => {
    const { compiled } = loadGrammar('edifact/CONTRL@1', grammarSource([doc]));
    const message =
      "UNH+1+CONTRL:D:3:UN'UCI+IC1+A:14+B:14+7'UCF+G1+X+Y+7'UCM+M1+ORDERS:D:96A:UN+4'" +
      "UCS+3+15'UCS+4'UCD+39+2:1'UCM+M2+ORDERS:D:96A:UN+7'UNT+9+1'";
    const parsed = parseEdifactInterchange(
      new TextEncoder().encode(`UNB+UNOC:3+B:14+A:14+261223:1000+1'${message}UNZ+1+1'`),
      compiled,
    );
    expect(parsed.issues).toEqual([]);
    const tree = parsed.documents[0]?.tree;
    if (tree === undefined) throw new Error('no message');
    const written = serializeDocument(tree, compiled, { registry: createCodecRegistry() });
    expect(written.issues).toEqual([]);
    expect(new TextDecoder().decode(written.bytes)).toContain(message);
  });
});
