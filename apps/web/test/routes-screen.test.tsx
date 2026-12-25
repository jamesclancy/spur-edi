// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RouteItem, RoutesScreen } from '../src/components/config/routes-screen';
import { TenantProviders } from '../src/components/providers';
import { operationName } from '../src/lib/graphql';
import type { RouteRow } from '../src/lib/routing-forms';
import { choices, route } from './routing-fixture';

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

describe('Routes (AC4, AC6)', () => {
  it('REQ-WEB-004 a route is created with ordered legs and merge policy through upsertRoute', async () => {
    wrap('DEVELOPER', <RoutesScreen routes={[route]} choices={choices} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New route' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByLabelText(/^Code/), 'NEW-ROUTE');
    await user.type(dialog.getByLabelText(/^Name/), 'New route');
    await user.click(dialog.getByRole('button', { name: 'Add inbound legs' }));
    const inLeg = within(dialog.getByRole('group', { name: 'Inbound legs 1' }));
    await user.selectOptions(inLeg.getByLabelText(/^Channel/), 'SFTP-IN');
    await user.selectOptions(inLeg.getByLabelText(/^Unknown partner policy/), 'ACCEPT');
    await user.click(dialog.getByRole('button', { name: 'Add outbound legs' }));
    await user.click(dialog.getByRole('button', { name: 'Add outbound legs' }));
    for (const n of [1, 2]) {
      const leg = within(dialog.getByRole('group', { name: `Outbound legs ${n}` }));
      await user.selectOptions(leg.getByLabelText(/^Channel/), 'AS2-OUT');
      await user.selectOptions(leg.getByLabelText(/^To partner/), n === 1 ? 'GLOBEX' : 'INITECH');
    }
    const second = within(dialog.getByRole('group', { name: 'Outbound legs 2' }));
    await user.selectOptions(second.getByLabelText('Kind'), 'window');
    await user.type(second.getByLabelText(/^Window seconds/), '600');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertRoute']));
    const { input } = (calls[0]?.variables ?? {}) as { input: Record<string, unknown> };
    expect(input).toMatchObject({
      code: 'NEW-ROUTE',
      name: 'New route',
      mode: 'TRANSLATE',
      active: true,
      inbound: [{ channelId: 'c-in', unknownPartnerPolicy: 'ACCEPT', editype: null, seq: 0 }],
      outbound: [
        { channelId: 'c-out', toPartnerId: 'p-globex', mergePolicy: { kind: 'none' }, seq: 0 },
        {
          channelId: 'c-out',
          toPartnerId: 'p-initech',
          mergePolicy: { kind: 'window', windowSeconds: 600 },
          seq: 1,
        },
      ],
    });
    expect(input.id).toBeUndefined();
    expect(refresh).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('REQ-WEB-004 a route is edited from its stored legs and keeps its id', async () => {
    wrap('DEVELOPER', <RoutesScreen routes={[route]} choices={choices} />);
    const row = screen.getByRole('row', { name: /GLOBEX-ORDERS/ });
    expect(row.textContent).toContain('AS2-OUT (window 300 s)');
    expect(row.textContent).toContain('SFTP-IN: */5 * * * * (Europe/Berlin)');
    expect(within(row).getByRole('link', { name: 'GLOBEX-ORDERS' }).getAttribute('href')).toBe(
      '/t/acme/config/routes/r-1',
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit GLOBEX-ORDERS' }));
    const dialog = within(screen.getByRole('dialog'));
    const out = within(dialog.getByRole('group', { name: 'Outbound legs 1' }));
    expect((out.getByLabelText(/^Envelope profile/) as HTMLInputElement).value).toBe(
      'GLOBEX EDIFACT',
    );
    expect((out.getByLabelText(/^Window seconds/) as HTMLInputElement).value).toBe('300');
    await user.clear(dialog.getByLabelText(/^Name/));
    await user.type(dialog.getByLabelText(/^Name/), 'Renamed');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.variables).toMatchObject({
      input: {
        id: 'r-1',
        name: 'Renamed',
        inbound: [{ channelId: 'c-in', seq: 0 }],
        outbound: [
          {
            channelId: 'c-out',
            editype: 'X12',
            messageType: '850',
            toPartnerId: 'p-globex',
            envelopeProfileId: 'e-1',
            testIndicator: false,
            mergePolicy: { kind: 'window', windowSeconds: 300 },
          },
        ],
      },
    });
  });

  it('WP-306e REQ-WEB-009 a rename saves each leg merge policy with its caps unchanged', async () => {
    const window = { kind: 'window', windowSeconds: 300, maxDocuments: 100, maxBytes: 1_000_000 };
    const perRun = { kind: 'per-run', maxDocuments: 50 };
    const capped: RouteRow = {
      ...route,
      outbound: [
        { ...route.outbound[0], mergePolicy: window } as RouteRow['outbound'][number],
        {
          ...route.outbound[0],
          id: 'ro-2',
          seq: 1,
          mergePolicy: perRun,
        } as RouteRow['outbound'][number],
      ],
    };
    wrap('DEVELOPER', <RoutesScreen routes={[capped]} choices={choices} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit GLOBEX-ORDERS' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.clear(dialog.getByLabelText(/^Name/));
    await user.type(dialog.getByLabelText(/^Name/), 'Renamed');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    const [call] = calls;
    const { input } = (call?.variables ?? {}) as { input: { name: string; outbound: unknown[] } };
    expect(input.name).toBe('Renamed');
    expect(input.outbound.map((l) => (l as { mergePolicy: unknown }).mergePolicy)).toEqual([
      window,
      perRun,
    ]);
  });

  it('REQ-WEB-004 a rename keeps stored references the choices cannot list', async () => {
    const unlisted: RouteRow = {
      ...route,
      inbound: [
        {
          ...route.inbound[0],
          fixedFromPartner: { id: 'p-far' },
          fixedToPartner: { id: 'p-globex' },
        } as RouteRow['inbound'][number],
      ],
      outbound: [
        {
          ...route.outbound[0],
          toPartner: { id: 'p-far' },
          toGroup: { id: 'g-empty' },
          envelopeProfile: { id: 'e-default' },
        } as RouteRow['outbound'][number],
      ],
    };
    wrap('DEVELOPER', <RoutesScreen routes={[unlisted]} choices={choices} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit GLOBEX-ORDERS' }));
    const dialog = within(screen.getByRole('dialog'));
    const out = within(dialog.getByRole('group', { name: 'Outbound legs 1' }));
    expect((out.getByLabelText(/^Envelope profile/) as HTMLSelectElement).value).toBe(
      'Unlisted (id e-default)',
    );
    expect((out.getByLabelText(/^To group/) as HTMLSelectElement).value).toBe(
      'Unlisted (id g-empty)',
    );
    await user.clear(dialog.getByLabelText(/^Name/));
    await user.type(dialog.getByLabelText(/^Name/), 'Renamed');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.variables).toMatchObject({
      input: {
        id: 'r-1',
        name: 'Renamed',
        inbound: [{ fixedFromPartnerId: 'p-far', fixedToPartnerId: 'p-globex' }],
        outbound: [{ toPartnerId: 'p-far', toGroupId: 'g-empty', envelopeProfileId: 'e-default' }],
      },
    });
  });

  it('REQ-API-005 dry run with no file or an empty file says so and uploads nothing', async () => {
    wrap('DEVELOPER', <RoutesScreen routes={[route]} choices={choices} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Dry run GLOBEX-ORDERS' }));
    await user.click(screen.getByRole('button', { name: 'Upload and dry run' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Choose a sample file first.');
    await user.upload(screen.getByLabelText('Sample file'), new File([], 'empty.edi'));
    await user.click(screen.getByRole('button', { name: 'Upload and dry run' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'empty.edi is empty; choose a file with content.',
      ),
    );
    expect(calls).toEqual([]);
    expect(puts).toEqual([]);
  });

  it('REQ-API-004 a route UserError shows on the leg field it names', async () => {
    responses.UpsertRoute = {
      upsertRoute: {
        route: null,
        errors: [
          {
            field: ['input', 'outbound', '0', 'messageType'],
            code: 'CONFIG_INVALID',
            message: 'Message type is not known',
          },
        ],
      },
    };
    wrap('ADMIN', <RoutesScreen routes={[route]} choices={choices} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit GLOBEX-ORDERS' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const field = within(screen.getByRole('group', { name: 'Outbound legs 1' })).getByLabelText(
      /^Message type/,
    );
    await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'));
    expect(screen.getByText('Message type is not known')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('REQ-API-005 dry run uploads the sample to the presigned URL and shows outputs and issues', async () => {
    responses.CreateConfigUpload = {
      createUpload: {
        uploadKey: 'uploads/acme/sample-1',
        url: 'https://payloads.mock.invalid/put/sample-1',
        headers: { 'content-type': 'application/octet-stream' },
      },
    };
    responses.DryRunRoute = {
      dryRunRoute: {
        ok: false,
        documents: 2,
        outputs: [
          {
            editype: 'X12',
            messageType: '850',
            toPartner: { code: 'GLOBEX' },
            channel: { code: 'AS2-OUT' },
            filename: 'GLOBEX-1.x12',
            preview: 'ISA*00*',
          },
        ],
        issues: [
          {
            code: 'SEG_MISSING',
            severity: 'ERROR',
            message: 'Segment BGM is missing',
            path: 'ORDERS/BGM',
            line: 3,
          },
        ],
        error: null,
      },
    };
    wrap('DEVELOPER', <RoutesScreen routes={[route]} choices={choices} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Dry run GLOBEX-ORDERS' }));
    const file = new File(["UNA:+.? 'UNB+UNOC:3"], 'C:\\samples\\orders.edi');
    await user.upload(screen.getByLabelText('Sample file'), file);
    await user.click(screen.getByRole('button', { name: 'Upload and dry run' }));
    await waitFor(() => expect(screen.getByText(/Dry run failed: 2 documents/)).toBeTruthy());
    expect(calls).toEqual([
      { op: 'CreateConfigUpload', variables: { purpose: 'SAMPLE', filename: 'orders.edi' } },
      { op: 'DryRunRoute', variables: { routeId: 'r-1', uploadKey: 'uploads/acme/sample-1' } },
    ]);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.url).toBe('https://payloads.mock.invalid/put/sample-1');
    expect(puts[0]?.init).toMatchObject({
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    });
    const outputs = screen.getByRole('table', { name: 'Outputs' });
    expect(outputs.textContent).toContain('GLOBEX-1.x12');
    expect(outputs.textContent).toContain('AS2-OUT');
    const issues = screen.getByRole('table', { name: 'Issues' });
    expect(issues.textContent).toContain('SEG_MISSING');
    expect(issues.textContent).toContain('Segment BGM is missing');
  });

  it('REQ-API-005 a failed presigned PUT is reported and dryRunRoute is not called', async () => {
    responses.CreateConfigUpload = {
      createUpload: { uploadKey: 'k', url: 'https://payloads.mock.invalid/k', headers: {} },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 })),
    );
    wrap('DEVELOPER', <RoutesScreen routes={[route]} choices={choices} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Dry run GLOBEX-ORDERS' }));
    await user.upload(screen.getByLabelText('Sample file'), new File(['x'], 'a.edi'));
    await user.click(screen.getByRole('button', { name: 'Upload and dry run' }));
    expect((await screen.findByRole('alert')).textContent).toContain('HTTP 403');
    expect(calls.map((c) => c.op)).toEqual(['CreateConfigUpload']);
  });
});

describe('REQ-WEB-004 operators and viewers see Routes read-only (AC10)', () => {
  for (const role of ['OPERATOR', 'VIEWER'] as const) {
    it(`REQ-WEB-004 ${role} gets no create, edit or dry run controls`, async () => {
      wrap(role, <RoutesScreen routes={[route]} choices={choices} />);
      expect(screen.queryByRole('button', { name: /New route|Edit |Dry run/ })).toBeNull();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'View GLOBEX-ORDERS' }));
      const dialog = within(screen.getByRole('dialog'));
      // Leg add and remove buttons sit in the form's disabled fieldset; nothing else can act.
      const live = dialog.getAllByRole('button').filter((b) => !b.closest('fieldset[disabled]'));
      expect(live).toEqual([]);
      expect(dialog.getByLabelText(/^Code/).closest('fieldset[disabled]')).not.toBeNull();
    });
  }
});

describe('Route item page (AC12)', () => {
  it('REQ-WEB-004 the route page is editable for a developer and saves with the route id', async () => {
    wrap('DEVELOPER', <RouteItem route={route} choices={choices} />);
    expect(screen.getByRole('heading', { name: 'Route GLOBEX-ORDERS' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Upload and dry run' })).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.variables).toMatchObject({ input: { id: 'r-1', code: 'GLOBEX-ORDERS' } });
  });

  it('REQ-WEB-004 the route page is read-only for a viewer', () => {
    wrap('VIEWER', <RouteItem route={route} choices={choices} />);
    expect(screen.queryByRole('button', { name: /Save|Upload and dry run/ })).toBeNull();
    expect(screen.getByLabelText(/^Name/).closest('fieldset[disabled]')).not.toBeNull();
  });
});
