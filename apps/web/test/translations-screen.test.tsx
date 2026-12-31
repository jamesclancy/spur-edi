// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuleItem, TranslationsScreen } from '../src/components/config/translations-screen';
import { TenantProviders } from '../src/components/providers';
import { operationName } from '../src/lib/graphql';
import type { RuleRow } from '../src/lib/rule-forms';
import { choices } from './routing-fixture';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  usePathname: () => '/t/acme/config/routes',
  useSearchParams: () => new URLSearchParams(),
}));

const calls: { op: string | undefined; variables: unknown }[] = [];
let responses: Record<string, unknown> = {};
vi.mock('../src/components/client-graphql', () => ({
  clientQuery: vi.fn(async (doc: { toString(): string }, _tenant: string, variables: unknown) => {
    const op = operationName(doc);
    calls.push({ op, variables });
    return responses[op ?? ''];
  }),
}));

const puts: { url: string; init: RequestInit }[] = [];
beforeEach(() => {
  calls.length = 0;
  puts.length = 0;
  refresh.mockClear();
  responses = {
    UpsertRoute: { upsertRoute: { route: { id: 'r-new' }, errors: [] } },
    UpsertTranslationRule: {
      upsertTranslationRule: { translationRule: { id: 't-new' }, errors: [] },
    },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      puts.push({ url, init });
      return new Response(null, { status: 200 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (role: Role, node: React.ReactNode) =>
  render(
    <TenantProviders tenant="acme" role={role}>
      {node}
    </TenantProviders>,
  );

const generic: RuleRow = {
  id: 't-1',
  fromEditype: 'EDIFACT',
  fromMessageType: 'ORDERS',
  alt: '',
  fromPartner: null,
  fromGroup: null,
  toPartner: null,
  toGroup: null,
  mapping: { id: 'm-1' },
  pinnedVersion: null,
  priority: 0,
  active: true,
  archivedAt: null,
};
const globexRule: RuleRow = {
  ...generic,
  id: 't-2',
  fromPartner: { id: 'p-globex' },
  pinnedVersion: { id: 'mv-1' },
};

describe('Translations (AC4, AC7)', () => {
  it('REQ-WEB-004 a rule is created through upsertTranslationRule with ids for the chosen codes', async () => {
    wrap('DEVELOPER', <TranslationsScreen rules={[generic, globexRule]} choices={choices} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New rule' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.selectOptions(dialog.getByLabelText(/^From editype/), 'X12');
    await user.type(dialog.getByLabelText(/^From message type/), '850');
    await user.selectOptions(dialog.getByLabelText(/^From group/), 'RETAIL');
    await user.selectOptions(dialog.getByLabelText(/^Mapping/), 'ORDERS-850');
    await user.selectOptions(dialog.getByLabelText(/^Pinned version/), 'ORDERS-850 v1');
    await user.clear(dialog.getByLabelText(/^Priority/));
    await user.type(dialog.getByLabelText(/^Priority/), '5');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertTranslationRule']));
    expect(calls[0]?.variables).toEqual({
      input: {
        id: undefined,
        fromEditype: 'X12',
        fromMessageType: '850',
        alt: '',
        fromPartnerId: null,
        fromGroupId: 'g-retail',
        toPartnerId: null,
        toGroupId: null,
        mappingId: 'm-1',
        pinnedVersionId: 'mv-1',
        priority: 5,
        active: true,
      },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('REQ-PRT-011 an AMBIGUOUS_TRANSLATION error on save shows on the priority field', async () => {
    responses.UpsertTranslationRule = {
      upsertTranslationRule: {
        translationRule: null,
        errors: [
          {
            field: ['input', 'priority'],
            code: 'AMBIGUOUS_TRANSLATION',
            message: 'Rule t-1 matches the same inputs with the same priority',
          },
        ],
      },
    };
    wrap('DEVELOPER', <TranslationsScreen rules={[generic, globexRule]} choices={choices} />);
    const user = userEvent.setup();
    const row = screen.getByRole('row', { name: /from GLOBEX/ });
    expect(row.textContent).toContain('ORDERS-850 v1');
    await user.click(within(row).getByRole('button', { name: /^Edit / }));
    const dialog = within(screen.getByRole('dialog'));
    expect((dialog.getByLabelText(/^From partner/) as HTMLInputElement).value).toBe('GLOBEX');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(dialog.getByLabelText(/^Priority/).getAttribute('aria-invalid')).toBe('true'),
    );
    expect(dialog.getByText(/matches the same inputs/)).toBeTruthy();
    expect(calls[0]?.variables).toMatchObject({ input: { id: 't-2', fromPartnerId: 'p-globex' } });
  });

  it('REQ-PRT-011 tester shows the winning rule, its score and every candidate with its score', async () => {
    responses.ResolveTranslation = {
      resolveTranslation: {
        rule: globexRule,
        score: 8,
        candidates: [
          { rule: globexRule, score: 8 },
          { rule: generic, score: 0 },
        ],
        errorCode: null,
      },
    };
    wrap('DEVELOPER', <TranslationsScreen rules={[generic, globexRule]} choices={choices} />);
    const user = userEvent.setup();
    const tester = within(screen.getByRole('form', { name: 'Which rule fires' }));
    await user.selectOptions(tester.getByLabelText(/^From editype/), 'EDIFACT');
    await user.type(tester.getByLabelText(/^From message type/), 'ORDERS');
    await user.selectOptions(tester.getByLabelText(/^From partner/), 'GLOBEX');
    await user.click(tester.getByRole('button', { name: 'Find rule' }));
    await waitFor(() => expect(screen.getByText(/^Winning rule:/)).toBeTruthy());
    expect(calls[0]).toEqual({
      op: 'ResolveTranslation',
      variables: {
        input: {
          fromEditype: 'EDIFACT',
          fromMessageType: 'ORDERS',
          alt: null,
          fromPartnerId: 'p-globex',
          toPartnerId: null,
        },
      },
    });
    expect(screen.getByText(/^Winning rule:/).textContent).toContain(
      'EDIFACT ORDERS, from GLOBEX, ORDERS-850, priority 0, score 8',
    );
    const rows = within(screen.getByRole('table', { name: 'Candidates' })).getAllByRole('row');
    expect(rows.map((r) => r.textContent)).toEqual([
      'RuleScoreFires',
      'EDIFACT ORDERS, from GLOBEX, ORDERS-850, priority 08Winner',
      'EDIFACT ORDERS, any partner, ORDERS-850, priority 00',
    ]);
  });

  it('REQ-PRT-011 tester says when no rule fires', async () => {
    responses.ResolveTranslation = {
      resolveTranslation: { rule: null, score: null, candidates: [], errorCode: 'NO_TRANSLATION' },
    };
    wrap('ADMIN', <TranslationsScreen rules={[]} choices={choices} />);
    const user = userEvent.setup();
    const tester = within(screen.getByRole('form', { name: 'Which rule fires' }));
    await user.selectOptions(tester.getByLabelText(/^From editype/), 'X12');
    await user.type(tester.getByLabelText(/^From message type/), '810');
    await user.click(tester.getByRole('button', { name: 'Find rule' }));
    expect(await screen.findByText('No rule fires (NO_TRANSLATION).')).toBeTruthy();
  });
});

describe('REQ-WEB-004 operators and viewers see Translations read-only (AC10)', () => {
  for (const role of ['OPERATOR', 'VIEWER'] as const) {
    it(`REQ-WEB-004 ${role} gets no create, edit or tester controls`, async () => {
      const user = userEvent.setup();
      wrap(role, <TranslationsScreen rules={[generic]} choices={choices} />);
      expect(screen.queryByRole('button', { name: /New rule|Edit |Find rule/ })).toBeNull();
      expect(screen.queryByRole('form', { name: 'Which rule fires' })).toBeNull();
      await user.click(screen.getByRole('button', { name: /^View / }));
      expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Save' })).toBeNull();
    });
  }
});

describe('Translation rule item page (AC12)', () => {
  it('REQ-WEB-004 the rule page is editable for a developer and saves with the rule id', async () => {
    wrap('DEVELOPER', <RuleItem rule={globexRule} choices={choices} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.variables).toMatchObject({ input: { id: 't-2', fromPartnerId: 'p-globex' } });
  });

  it('REQ-WEB-004 the rule page is read-only for an operator', () => {
    wrap('OPERATOR', <RuleItem rule={globexRule} choices={choices} />);
    expect(screen.getByRole('heading', { name: 'Translation rule EDIFACT ORDERS' })).toBeTruthy();
    expect((screen.getByLabelText(/^From partner/) as HTMLInputElement).value).toBe('GLOBEX');
    expect(screen.getByLabelText(/^From partner/).closest('fieldset[disabled]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});
