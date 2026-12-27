// WP-715: one helper gives the grammar a stored tree is written with, for the flush's merge members
// and for a document restarted from its stage (SPEC-Q-540).
import type { GrammarDocument } from '@spur/grammar';
import type { CompiledConfig } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { memberGrammar } from '../../src/flush/stage.ts';
import { GrammarLookup } from '../../src/parse/config.ts';
import { recordedGrammar } from '../../src/parse/recorded-grammar.ts';
import { documentGrammar } from '../../src/parse/restart.ts';
import { ACK_999, CONTRL } from '../acks/support.ts';
import { DEMO_850 } from '../envelope/support.ts';
import { TENANT } from '../framework/support.ts';
import { grammarRow } from './support.ts';

const lookup = () =>
  new GrammarLookup({
    grammars: [grammarRow(DEMO_850), grammarRow(CONTRL), grammarRow(ACK_999, TENANT)],
  } as Pick<CompiledConfig, 'grammars'> as CompiledConfig);
const id = ({ grammar }: { grammar: GrammarDocument }) =>
  `${grammar.messageType}@${grammar.version}`;

describe('WP-715 one recorded-grammar helper', () => {
  it('SPEC-Q-540 AC3 flush and parse restart use the same helper', () => {
    expect(memberGrammar).toBe(recordedGrammar);
    expect(documentGrammar).toBe(recordedGrammar);
  });

  it('SPEC-Q-540 AC3 a record without a grammar: own name, then the envelope lookup, CONTRL at its pack version', () => {
    const grammars = lookup();
    expect(id(recordedGrammar(grammars, 'x12', 'DEMO_850', undefined))).toBe('DEMO_850@1');
    expect(id(recordedGrammar(grammars, 'x12', '850', undefined))).toBe('DEMO_850@1');
    expect(id(recordedGrammar(grammars, 'x12', '999', undefined))).toBe('DEMO_999@1');
    expect(id(recordedGrammar(grammars, 'edifact', 'CONTRL', undefined))).toBe('CONTRL_22@1');
    expect(() => recordedGrammar(grammars, 'x12', undefined, undefined)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});
