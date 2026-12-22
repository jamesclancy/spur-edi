// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrammarEditor } from '../src/components/grammars/grammar-editor';
import { TenantProviders } from '../src/components/providers';
import {
  OVERLAY_ID,
  overlayGrammar,
  PACK_ID,
  PUBLISHED_ID,
  packGrammar,
  publishedGrammar,
} from './fixtures/grammars';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
// Monaco needs a real browser; a textarea stands in for it (the e2e specs use the real editor).
vi.mock('next/dynamic', () => ({
  default: () =>
    function YamlStub(props: {
      value: string;
      onChange: (v: string) => void;
      readOnly: boolean;
      label: string;
    }) {
      return (
        <textarea
          aria-label={props.label}
          value={props.value}
          readOnly={props.readOnly}
          onChange={(e) => props.onChange(e.target.value)}
        />
      );
    },
}));

const BY_ID: Record<string, unknown> = {
  [OVERLAY_ID]: overlayGrammar,
  [PACK_ID]: packGrammar,
  [PUBLISHED_ID]: publishedGrammar,
};

type Op = { operationName: string; variables: Record<string, unknown> };
let calls: Op[] = [];
let publishErrors: { field: string[] | null; code: string; message: string }[] = [];

beforeEach(() => {
  calls = [];
  publishErrors = [];
  push.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Op;
      calls.push(body);
      const data =
        body.operationName === 'GrammarEditor'
          ? { grammar: BY_ID[String(body.variables.id)] ?? null }
          : body.operationName === 'PublishGrammar'
            ? {
                publishGrammar: {
                  grammar: publishErrors.length
                    ? null
                    : { id: OVERLAY_ID, version: 2, status: 'PUBLISHED' },
                  errors: publishErrors,
                },
              }
            : {};
      return new Response(JSON.stringify({ data }), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderEditor(id: string, role: Role = 'DEVELOPER') {
  render(
    <TenantProviders tenant="acme" role={role}>
      <GrammarEditor id={id} />
    </TenantProviders>,
  );
  return screen.findByRole('heading', { level: 1 });
}

describe('grammar publish (WP-516 AC6, AC7)', () => {
  it('REQ-WEB-004 publish asks for confirmation, calls publishGrammar and locks the version', async () => {
    const user = userEvent.setup();
    await renderEditor(OVERLAY_ID);
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog', { name: 'Publish ORDERS_GLOBEX v2?' });
    expect(calls.some((c) => c.operationName === 'PublishGrammar')).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Publish version 2' }));
    await screen.findByText('Published version: read-only.');
    expect(calls.filter((c) => c.operationName === 'PublishGrammar')).toEqual([
      { operationName: 'PublishGrammar', variables: { id: OVERLAY_ID }, query: expect.any(String) },
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save draft' })).toBeNull();
    expect(screen.getByRole('button', { name: 'New draft' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: /\(read-only\)/ })).toBeTruthy();
  });

  it('REQ-WEB-004 cancel closes the dialog without publishing', async () => {
    const user = userEvent.setup();
    await renderEditor(OVERLAY_ID);
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.some((c) => c.operationName === 'PublishGrammar')).toBe(false);
    expect(screen.queryByText('Published version: read-only.')).toBeNull();
  });

  it('REQ-API-004 a UserError from publishGrammar shows in the dialog and keeps the draft', async () => {
    publishErrors = [{ field: ['id'], code: 'CONFIG_INVALID', message: 'Base pack retired' }];
    const user = userEvent.setup();
    await renderEditor(OVERLAY_ID);
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Publish version 2' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('CONFIG_INVALID: Base pack retired (id)');
    expect(screen.queryByText('Published version: read-only.')).toBeNull();
    // The modal hides the editor from the accessibility tree while open.
    expect(screen.getByRole('button', { name: 'Save draft', hidden: true })).toBeTruthy();
  });

  it('REQ-WEB-004 publish is disabled with a hint while the draft has unsaved changes', async () => {
    await renderEditor(OVERLAY_ID);
    const editor = screen.getByRole('textbox', { name: /Grammar YAML/ });
    fireEvent.change(editor, { target: { value: `${(editor as HTMLTextAreaElement).value}\n` } });
    const publish = screen.getByRole('button', { name: 'Publish' }) as HTMLButtonElement;
    expect(publish.disabled).toBe(true);
    expect(screen.getByText('Save the draft before publishing.')).toBeTruthy();
    expect(publish.getAttribute('aria-describedby')).toBe('publish-hint');
  });

  it('REQ-WEB-004 shared packs and published versions show no publish control for anyone', async () => {
    await renderEditor(PACK_ID, 'ADMIN');
    expect(screen.getByText('Shared pack: read-only.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    cleanup();
    await renderEditor(PUBLISHED_ID, 'ADMIN');
    expect(screen.getByText('Published version: read-only.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
  });

  for (const role of ['OPERATOR', 'VIEWER'] as const) {
    it(`REQ-WEB-004 ${role.toLowerCase()}s see no publish control on a draft`, async () => {
      await renderEditor(OVERLAY_ID, role);
      expect(screen.getByText('Your role can view this grammar but not edit it.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
      // The reference page stays open to every role.
      expect(screen.getByRole('link', { name: 'Reference page' }).getAttribute('href')).toBe(
        `/t/acme/config/grammars/${OVERLAY_ID}/reference`,
      );
    });
  }
});
