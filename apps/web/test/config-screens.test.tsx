// @vitest-environment happy-dom
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import type { Role } from '@spur/ui';
import { humanize, type JsonSchema, SchemaForm } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createFormRegistry } from '../scripts/form-registry';
import { type ChannelRow, ChannelsScreen } from '../src/components/config/channels-screen';
import {
  type PartnerGroupSummary,
  type PartnerRow,
  PartnersScreen,
} from '../src/components/config/partners-screen';
import { TenantProviders } from '../src/components/providers';
import { channelFormSchema } from '../src/lib/config-forms';
import { ACK_SLA_HELP, buildFormSchemas } from '../src/lib/form-schemas';
import { operationName } from '../src/lib/graphql';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  usePathname: () => '/t/acme/config/channels',
  useSearchParams: () => new URLSearchParams(),
}));

// AC1 must not trust scripts/form-registry.ts: every `register…Channel(s)` function that
// @spur/channels exports is wrapped to record the channel types it adds, so a channel package the
// form registry forgets to call fails the AC1 test.
type TypesSource = { types(): { type: string; directions: readonly string[] }[] };
const channelExports = vi.hoisted(() => ({
  names: [] as string[],
  added: new Map<string, string[]>(),
}));
vi.mock('@spur/channels', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const keys = (registry: TypesSource) =>
    registry.types().flatMap((t) => t.directions.map((d) => `${t.type}:${d}`));
  const out: Record<string, unknown> = { ...actual };
  for (const [name, fn] of Object.entries(actual)) {
    if (!/^register\w*Channels?$/.test(name) || typeof fn !== 'function') continue;
    channelExports.names.push(name);
    out[name] = (registry: TypesSource, ...rest: unknown[]) => {
      const before = new Set(keys(registry));
      const result: unknown = fn(registry, ...rest);
      const added = keys(registry).filter((k) => !before.has(k));
      channelExports.added.set(name, [...(channelExports.added.get(name) ?? []), ...added]);
      return result;
    };
  }
  return out;
});

const calls: { op: string | undefined; variables: unknown }[] = [];
let responses: Record<string, unknown> = {};
vi.mock('../src/components/client-graphql', () => ({
  clientQuery: vi.fn(async (doc: { toString(): string }, _tenant: string, variables: unknown) => {
    const op = operationName(doc);
    calls.push({ op, variables });
    return responses[op ?? ''];
  }),
}));

beforeEach(() => {
  calls.length = 0;
  refresh.mockClear();
  responses = {
    UpsertChannel: { upsertChannel: { channel: { id: 'c-new' }, errors: [] } },
    SetChannelSecret: { setChannelSecret: { channel: { id: 'c1', hasSecret: true }, errors: [] } },
    UpsertPartner: { upsertPartner: { partner: { id: 'p-new' }, errors: [] } },
    ConfigMemberPicker: pickerPage(allPartners),
  };
});
afterEach(cleanup);

/** Labels of a schema's top-level fields, as SchemaForm writes them; fixed `const` tags have none. */
const humanizeKeys = (schema: JsonSchema) =>
  Object.entries(schema.properties ?? {})
    .filter(([, child]) => !('const' in child))
    .map(([key, child]) => (child.title ?? humanize(key)).replace(/[()*]/g, '.'));

const domain = {
  envelopeProfileSettings: envelopeProfileSettingsSchema,
  partnerAttributes: partnerAttributesSchema,
};
const schemas = buildFormSchemas(createFormRegistry(), domain);

const sftp: ChannelRow = {
  archivedAt: null,
  id: 'c1',
  code: 'GLOBEX-SFTP',
  name: 'Globex SFTP',
  direction: 'IN',
  type: 'sftp',
  settings: {
    host: 'sftp.globex.test',
    username: 'acme',
    hostKeys: [`SHA256:${'a'.repeat(43)}`],
    inboundPath: '/out',
  },
  hasSecret: false,
  scheduleCron: '*/5 * * * *',
  timezone: 'UTC',
  filenameTemplate: null,
  archive: false,
  active: true,
  lastSuccessAt: null,
};

function renderChannels(role: Role, channelSchemas = schemas.channels) {
  render(
    <TenantProviders tenant="acme" role={role}>
      <ChannelsScreen
        channels={[sftp]}
        egressAddresses={['203.0.113.10']}
        schemas={channelSchemas}
      />
    </TenantProviders>,
  );
}

describe('REQ-WEB-009 forms generated from settings schemas (AC1)', () => {
  it('REQ-WEB-009 WP-707 AC10 every registered channel type and direction gets a form with its fields', () => {
    channelExports.added.clear();
    const generated = buildFormSchemas(createFormRegistry(), domain);
    // Every register function packages/channels exports ran and added channel types.
    expect(channelExports.names.length).toBeGreaterThanOrEqual(7);
    expect(channelExports.names).toContain('registerMailChannels');
    for (const name of channelExports.names) {
      expect(
        channelExports.added.get(name)?.length ?? 0,
        `${name} is not registered`,
      ).toBeGreaterThan(0);
    }
    const expected = [...channelExports.added.values()].flat().sort();
    expect(expected).toEqual(
      expect.arrayContaining([
        'smtp:out',
        'imap:in',
        'pop3:in',
        'ses-in:in',
        // WP-707 AC10: the `database` channel's settings get a generated form too.
        'database:in',
        'database:out',
      ]),
    );
    const forms = (s: typeof schemas) =>
      s.channels.map((c) => `${c.type}:${c.direction.toLowerCase()}`).sort();
    expect(forms(generated)).toEqual(expected);
    expect(forms(schemas)).toEqual(expected);
    for (const c of schemas.channels) {
      render(<SchemaForm schema={channelFormSchema(c.settings, c.direction)} label={c.type} />);
      const form = screen.getByRole('form', { name: c.type });
      for (const label of humanizeKeys(c.settings)) {
        expect(
          within(form).getAllByText(new RegExp(`^(Set )?${label}`, 'i')).length,
        ).toBeGreaterThan(0);
      }
      cleanup();
    }
  });

  it('REQ-WEB-009 each envelope profile schema gets a form', () => {
    // WP-704 adds the IDoc profile (section 9 "Envelope data"), WP-703 the TRADACOMS one.
    expect(Object.keys(schemas.envelope).sort()).toEqual(['EDIFACT', 'IDOC', 'TRADACOMS', 'X12']);
    for (const [editype, schema] of Object.entries(schemas.envelope)) {
      render(<SchemaForm schema={schema} label={editype} />);
      const form = screen.getByRole('form', { name: editype });
      for (const label of humanizeKeys(schema)) {
        expect(
          within(form).getAllByText(new RegExp(`^(Set )?${label}`, 'i')).length,
        ).toBeGreaterThan(0);
      }
      cleanup();
    }
  });

  it('REQ-WEB-009 form generated for a new channel type with no other change', async () => {
    const registry = createFormRegistry();
    registry.registerOutbound({
      type: 'dummy',
      settings: z.strictObject({
        endpoint: z.string().min(1),
        retries: z.number().int().min(0).default(2),
        mode: z.enum(['fast', 'safe']),
      }),
      secretFields: [{ name: 'apiKey', required: true }],
      supportsRename: false,
      send: () => Promise.reject(new Error('unused')),
      test: () => Promise.reject(new Error('unused')),
    });
    renderChannels('ADMIN', buildFormSchemas(registry, domain).channels);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New channel' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.selectOptions(dialog.getByLabelText('Direction'), 'OUT');
    await user.selectOptions(dialog.getByLabelText('Type'), 'dummy');
    await user.type(screen.getByLabelText(/^Code/), 'DUMMY-OUT');
    await user.type(screen.getByLabelText(/^Name/), 'Dummy');
    await user.type(screen.getByLabelText(/^Endpoint/), 'queue-1');
    await user.selectOptions(screen.getByLabelText(/^Mode/), 'safe');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertChannel']));
    expect(calls[0]?.variables).toEqual({
      input: {
        code: 'DUMMY-OUT',
        name: 'Dummy',
        active: true,
        archive: false,
        type: 'dummy',
        direction: 'OUT',
        settings: { endpoint: 'queue-1', retries: 2, mode: 'safe' },
      },
    });
    expect(refresh).toHaveBeenCalled();
  });
});

describe('CR-038 open point 3 the plain ftp warning (WP-531 AC7)', () => {
  it.each(['IN', 'OUT'])(
    'CR-038 WP-531 AC7 the %s channel form warns that ftp is not encrypted, not for ftps or sftp',
    async (direction) => {
      renderChannels('ADMIN');
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'New channel' }));
      const dialog = within(screen.getByRole('dialog'));
      await user.selectOptions(dialog.getByLabelText('Direction'), direction);
      await user.selectOptions(dialog.getByLabelText('Type'), 'ftp');
      const note = dialog.getByRole('note');
      expect(note.textContent).toMatch(/not encrypted/);
      expect(note.textContent).toMatch(/credentials/);
      expect(note.textContent).toMatch(/ftps or sftp/);
      for (const type of ['ftps', 'sftp']) {
        await user.selectOptions(dialog.getByLabelText('Type'), type);
        expect(dialog.queryByRole('note')).toBeNull();
      }
    },
  );
});

describe('REQ-CH-004 channel secrets (AC2)', () => {
  it('REQ-CH-004 a developer does not see Set secret', () => {
    renderChannels('DEVELOPER');
    expect(screen.queryByRole('button', { name: /Set secret/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit GLOBEX-SFTP' })).toBeTruthy();
  });

  it('REQ-CH-004 an admin sets a secret through setChannelSecret, never upsertChannel', async () => {
    renderChannels('ADMIN');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Set secret for GLOBEX-SFTP' }));
    const password = screen.getByLabelText(/^Password/) as HTMLInputElement;
    expect(password.type).toBe('password');
    expect(password.value).toBe('');
    await user.type(password, 'pw-1');
    await user.click(screen.getByRole('button', { name: 'Set secret' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['SetChannelSecret']));
    expect(calls[0]?.variables).toEqual({ channelId: 'c1', secret: { password: 'pw-1' } });
  });

  it('REQ-CH-004 the channel form has no secret fields', async () => {
    renderChannels('ADMIN');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit GLOBEX-SFTP' }));
    const form = screen.getByRole('form', { name: 'Channel GLOBEX-SFTP' });
    expect(within(form).queryByLabelText(/Password|Private key|Passphrase/)).toBeNull();
  });
});

describe('REQ-API-004 server field errors (AC3)', () => {
  it('REQ-API-004 a UserError on ["settings", "host"] shows inline on the host field', async () => {
    responses.UpsertChannel = {
      upsertChannel: {
        channel: null,
        errors: [
          {
            field: ['input', 'settings', 'host'],
            code: 'CONFIG_INVALID',
            message: 'Host is not allowed',
          },
        ],
      },
    };
    renderChannels('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit GLOBEX-SFTP' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Host is not allowed');
    const host = screen.getByLabelText(/^Host \*/);
    expect(host.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(`${host.id}-error`)?.textContent).toBe('Host is not allowed');
    expect(calls[0]?.variables).toMatchObject({
      input: {
        id: 'c1',
        type: 'sftp',
        direction: 'IN',
        scheduleCron: '*/5 * * * *',
        settings: sftp.settings,
      },
    });
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('REQ-CH-005 test connection (AC5)', () => {
  it('REQ-CH-005 shows latency on success', async () => {
    responses.TestChannel = {
      testChannel: { ok: true, latencyMs: 42, errorCode: null, message: null },
    };
    renderChannels('DEVELOPER');
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Test connection for GLOBEX-SFTP' }));
    expect(await screen.findByText('Connected in 42 ms')).toBeTruthy();
  });

  it('REQ-CH-005 shows the error code and message on failure', async () => {
    responses.TestChannel = {
      testChannel: {
        ok: false,
        latencyMs: null,
        errorCode: 'CHANNEL_AUTH',
        message: 'No secret is set',
      },
    };
    renderChannels('DEVELOPER');
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Test connection for GLOBEX-SFTP' }));
    expect(await screen.findByText('CHANNEL_AUTH: No secret is set')).toBeTruthy();
  });

  it('REQ-CH-005 a refresh of the list does not erase a test result', async () => {
    responses.TestChannel = {
      testChannel: { ok: true, latencyMs: 42, errorCode: null, message: null },
    };
    const admin: Role = 'ADMIN';
    const view = (channels: ChannelRow[]) => (
      <TenantProviders tenant="acme" role={admin}>
        <ChannelsScreen
          channels={channels}
          egressAddresses={['203.0.113.10']}
          schemas={schemas.channels}
        />
      </TenantProviders>
    );
    const { rerender } = render(view([sftp]));
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Test connection for GLOBEX-SFTP' }));
    expect(await screen.findByText('Connected in 42 ms')).toBeTruthy();
    // router.refresh() delivers new props: the row now has a secret.
    rerender(view([{ ...sftp, hasSecret: true }]));
    expect(screen.getByText('Set')).toBeTruthy();
    expect(screen.getByText('Connected in 42 ms')).toBeTruthy();
  });

  it('REQ-ARC-004 shows the egress IP addresses', () => {
    renderChannels('VIEWER');
    expect(screen.getByRole('region', { name: 'Egress IP addresses' }).textContent).toContain(
      '203.0.113.10',
    );
  });
});

const partner: PartnerRow = {
  id: 'p1',
  code: 'GLOBEX',
  name: 'Globex',
  isSelf: false,
  active: true,
  archivedAt: null,
  ackSlaMinutes: 60,
  attributes: {},
  identifiers: [{ standard: 'X12', qualifier: 'ZZ', value: 'GLOBEX' }],
  groups: [{ id: 'g1', code: 'RETAIL', name: 'Retail' }],
  envelopeProfiles: [
    { archivedAt: null, id: 'e1', editype: 'X12', settings: { editype: 'x12', senderId: 'ACME' } },
  ],
};

const globex2: PartnerRow = { ...partner, id: 'p2', code: 'INITECH', name: 'Initech', groups: [] };
const allPartners = [
  { id: 'p1', code: 'GLOBEX', name: 'Globex' },
  { id: 'p2', code: 'INITECH', name: 'Initech' },
];
const group = (id: string, code: string, name: string, memberIds: string[]) => ({
  id,
  code,
  name,
  members: allPartners.filter((p) => memberIds.includes(p.id)),
  memberIds,
});
const retail = group('g1', 'RETAIL', 'Retail', ['p1', 'p2']);
const wholesale = group('g2', 'WHOLESALE', 'Wholesale', ['p2']);

/** One page of the member picker's `partners` query. */
const pickerPage = (
  nodes: { id: string; code: string; name: string }[],
  endCursor: string | null = null,
  hasNextPage = false,
) => ({
  partners: { pageInfo: { hasNextPage, endCursor }, edges: nodes.map((node) => ({ node })) },
});

/** The calls other than the group dialog's member picker queries. */
const sent = () => calls.filter((c) => c.op !== 'ConfigMemberPicker');

interface PartnerWorld {
  partners?: PartnerRow[];
  groups?: PartnerGroupSummary[];
}

function partnersTree(role: Role, world: PartnerWorld = {}) {
  return (
    <TenantProviders tenant="acme" role={role}>
      <PartnersScreen
        partners={world.partners ?? [partner]}
        pageInfo={{ hasNextPage: false }}
        groups={world.groups ?? [group('g1', 'RETAIL', 'Retail', ['p1'])]}
        partnerSchema={schemas.partner}
        envelopeSchemas={schemas.envelope}
      />
    </TenantProviders>
  );
}

function renderPartners(role: Role, world: PartnerWorld = {}) {
  const view = render(partnersTree(role, world));
  return { rerender: (next: PartnerWorld) => view.rerender(partnersTree(role, next)) };
}

/** Opens the partner dialog of GLOBEX on one of its tabs. */
async function openPartnerTab(
  user: ReturnType<typeof userEvent.setup>,
  tab: 'Groups' | 'Envelope profiles',
  action: 'Edit' | 'View' = 'Edit',
) {
  await user.click(screen.getByRole('button', { name: `${action} GLOBEX` }));
  await user.click(screen.getByRole('tab', { name: tab }));
  return within(screen.getByRole('dialog'));
}

describe('REQ-WEB-004 partners CRUD controls (AC4)', () => {
  it('REQ-WEB-004 a developer creates a partner with identifiers and ack SLA', async () => {
    renderPartners('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New partner' }));
    await user.type(screen.getByLabelText(/^Code/), 'INITECH');
    await user.type(screen.getByLabelText(/^Name/), 'Initech');
    await user.type(screen.getByLabelText(/^Ack sla minutes/), '120');
    await user.click(screen.getByRole('button', { name: 'Add identifiers' }));
    await user.type(screen.getByLabelText(/^Standard/), 'X12');
    await user.type(screen.getByLabelText(/^Qualifier/), 'ZZ');
    await user.type(screen.getByLabelText(/^Value/), 'INITECH');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertPartner']));
    expect(calls[0]?.variables).toEqual({
      input: {
        code: 'INITECH',
        name: 'Initech',
        isSelf: false,
        active: true,
        ackSlaMinutes: 120,
        identifiers: [{ standard: 'X12', qualifier: 'ZZ', value: 'INITECH' }],
      },
    });
    expect(refresh).toHaveBeenCalled();
  });
});

describe('REQ-WEB-004 Q-506 removing a partner identifier', () => {
  it('REQ-WEB-004 Q-506 removing every identifier from a partner sends identifiers: []', async () => {
    renderPartners('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit GLOBEX' }));
    await user.click(screen.getByRole('button', { name: 'Remove identifiers 1' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertPartner']));
    // SPEC-Q-506: `identifiers` has a schema default, so an empty list is sent and clears them.
    expect(calls[0]?.variables).toMatchObject({ input: { id: 'p1', identifiers: [] } });
  });
});

describe('WP-317 AC6 CR-032 partner acknowledgement settings in the console', () => {
  it('REQ-ACK-004 WP-317 AC6 emptying the deadline clears it and the checkbox saves', async () => {
    renderPartners('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit GLOBEX' }));
    const deadline = screen.getByLabelText(/^Ack sla minutes/);
    expect(screen.getByText(ACK_SLA_HELP)).toBeTruthy();
    await user.clear(deadline);
    const box = screen.getByRole('checkbox', { name: 'Partner acknowledges our files' });
    expect((box as HTMLInputElement).checked).toBe(false);
    await user.click(box);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertPartner']));
    expect(calls[0]?.variables).toMatchObject({
      input: { id: 'p1', ackSlaMinutes: null, attributes: { acknowledgesOurFiles: true } },
    });
  });

  it('REQ-ACK-004 WP-317 AC6 the saved setting reloads checked and the list shows Default', async () => {
    const saved = { ...partner, ackSlaMinutes: null, attributes: { acknowledgesOurFiles: true } };
    renderPartners('DEVELOPER', { partners: [saved] });
    const row = screen.getByRole('row', { name: /GLOBEX/ });
    expect(within(row).getByText('Default')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit GLOBEX' }));
    const box = screen.getByRole('checkbox', { name: 'Partner acknowledges our files' });
    expect((box as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/^Ack sla minutes/) as HTMLInputElement).value).toBe('');
  });

  it('REQ-ACK-002 WP-317 AC6 the acknowledgement we send keeps its own group', async () => {
    renderPartners('DEVELOPER');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit GLOBEX' }));
    expect(screen.getByLabelText('Set acknowledgement we send')).toBeTruthy();
  });
});

describe('REQ-WEB-004 read-only config screens below developer (AC10)', () => {
  for (const role of ['OPERATOR', 'VIEWER'] as const) {
    it(`REQ-WEB-004 ${role} sees channels with no create, edit, secret or test controls`, async () => {
      renderChannels(role);
      expect(screen.getByRole('table', { name: 'Channels' })).toBeTruthy();
      for (const name of [/New channel/, /^Edit/, /Set secret/, /Test connection/]) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
      await userEvent.setup().click(screen.getByRole('button', { name: 'View GLOBEX-SFTP' }));
      const form = screen.getByRole('form', { name: 'Channel GLOBEX-SFTP' });
      expect(within(form).queryByRole('button', { name: 'Save' })).toBeNull();
      expect((within(form).getByLabelText(/^Host( \*)?$/) as HTMLInputElement).value).toBe(
        'sftp.globex.test',
      );
    });

    it(`REQ-WEB-004 ${role} sees partners with no create, edit or delete controls`, async () => {
      renderPartners(role);
      for (const name of [/New partner/, /New group/, /^Edit/, /^Delete/]) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
      await userEvent.setup().click(screen.getByRole('button', { name: 'View GLOBEX' }));
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    });
  }
});

describe('REQ-WEB-009 envelope profiles per partner and editype (AC1, AC4)', () => {
  beforeEach(() => {
    responses.UpsertEnvelopeProfile = {
      upsertEnvelopeProfile: { envelopeProfile: { id: 'e-new' }, errors: [] },
    };
  });

  it('REQ-WEB-009 an existing envelope profile is edited through upsertEnvelopeProfile', async () => {
    renderPartners('DEVELOPER');
    const user = userEvent.setup();
    const dialog = await openPartnerTab(user, 'Envelope profiles');
    const form = within(dialog.getByRole('form', { name: 'X12 envelope profile' }));
    expect((form.getByLabelText(/^Sender id/) as HTMLInputElement).value).toBe('ACME');
    await user.type(form.getByLabelText(/^Receiver id/), 'GLOBEX');
    await user.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertEnvelopeProfile']));
    expect(calls[0]?.variables).toEqual({
      input: {
        id: 'e1',
        partnerId: 'p1',
        editype: 'X12',
        // SPEC-Q-440: an untouched optional list is left out under Q-440's decision (WP-318 AC10).
        settings: { editype: 'x12', senderId: 'ACME', receiverId: 'GLOBEX' },
      },
    });
    expect(refresh).toHaveBeenCalled();
  });

  it('REQ-WEB-009 a new envelope profile is added for a missing editype and shows after the refresh', async () => {
    const { rerender } = renderPartners('DEVELOPER');
    const user = userEvent.setup();
    const dialog = await openPartnerTab(user, 'Envelope profiles');
    expect((dialog.getByLabelText('Editype') as HTMLSelectElement).value).toBe('EDIFACT');
    await user.click(dialog.getByRole('button', { name: 'Add envelope profile' }));
    const form = within(dialog.getByRole('form', { name: 'New EDIFACT envelope profile' }));
    await user.type(form.getByLabelText(/^Syntax identifier/), 'UNOC');
    await user.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertEnvelopeProfile']));
    expect(calls[0]?.variables).toEqual({
      input: {
        partnerId: 'p1',
        editype: 'EDIFACT',
        // SPEC-Q-440: an untouched optional list is left out under Q-440's decision (WP-318 AC10).
        settings: { editype: 'edifact', syntaxIdentifier: 'UNOC' },
      },
    });
    expect(dialog.queryByRole('form', { name: 'New EDIFACT envelope profile' })).toBeNull();
    // The refreshed page brings the new profile; the open dialog shows it and offers no second add.
    rerender({
      partners: [
        {
          ...partner,
          envelopeProfiles: [
            ...partner.envelopeProfiles,
            {
              archivedAt: null,
              id: 'e-new',
              editype: 'EDIFACT',
              settings: { editype: 'edifact', syntaxIdentifier: 'UNOC' },
            },
          ],
        },
      ],
    });
    const fresh = within(screen.getByRole('dialog'));
    expect(fresh.getByRole('form', { name: 'EDIFACT envelope profile' })).toBeTruthy();
    // Only IDOC (WP-704) and TRADACOMS (WP-703) are still missing, so the add offers them and no
    // second EDIFACT.
    expect((fresh.getByLabelText('Editype') as HTMLSelectElement).value).toBe('IDOC');
    expect(
      [...(fresh.getByLabelText('Editype') as HTMLSelectElement).options].map((o) => o.value),
    ).toEqual(['IDOC', 'TRADACOMS']);
  });

  it('REQ-API-004 a settings UserError shows inline on the envelope profile field', async () => {
    responses.UpsertEnvelopeProfile = {
      upsertEnvelopeProfile: {
        envelopeProfile: null,
        errors: [
          {
            field: ['input', 'settings', 'senderId'],
            code: 'CONFIG_INVALID',
            message: 'Unknown sender',
          },
        ],
      },
    };
    renderPartners('DEVELOPER');
    const user = userEvent.setup();
    const dialog = await openPartnerTab(user, 'Envelope profiles');
    const form = within(dialog.getByRole('form', { name: 'X12 envelope profile' }));
    await user.click(form.getByRole('button', { name: 'Save' }));
    await form.findByText('Unknown sender');
    const sender = form.getByLabelText(/^Sender id/);
    expect(sender.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(`${sender.id}-error`)?.textContent).toBe('Unknown sender');
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('WP-318 hook settings in the generated forms (AC10)', () => {
  beforeEach(() => {
    responses.UpsertEnvelopeProfile = {
      upsertEnvelopeProfile: { envelopeProfile: { id: 'e1' }, errors: [] },
    };
  });

  it('REQ-WEB-009 CR-030 every outbound channel form has filenameHook and no inbound form has it', () => {
    const out = schemas.channels.filter((c) => c.direction === 'OUT');
    const inbound = schemas.channels.filter((c) => c.direction === 'IN');
    expect(out.length).toBeGreaterThanOrEqual(8);
    for (const c of out) expect(Object.keys(c.settings.properties ?? {})).toContain('filenameHook');
    for (const c of inbound) {
      expect(Object.keys(c.settings.properties ?? {})).not.toContain('filenameHook');
    }
    const sftpOut = out.find((c) => c.type === 'sftp');
    render(<SchemaForm schema={channelFormSchema(sftpOut?.settings ?? {}, 'OUT')} label="out" />);
    expect(screen.getByText(/^(Set )?Filename hook/i)).toBeTruthy();
  });

  it('REQ-WEB-009 CR-030 Q-387 the X12 and EDIFACT envelope forms show overrideHook and overridableFields', () => {
    // IDoc and TRADACOMS profiles have no override hook (WP-704, WP-703).
    for (const editype of ['IDOC', 'TRADACOMS']) {
      expect(Object.keys(schemas.envelope[editype]?.properties ?? {})).not.toContain(
        'overrideHook',
      );
    }
    for (const [editype, schema] of Object.entries(schemas.envelope)) {
      if (editype === 'IDOC' || editype === 'TRADACOMS') continue;
      expect(Object.keys(schema.properties ?? {})).toEqual(
        expect.arrayContaining(['overrideHook', 'overridableFields']),
      );
      render(<SchemaForm schema={schema} label={editype} />);
      const form = within(screen.getByRole('form', { name: editype }));
      expect(form.getAllByText(/^(Set )?Override hook/i).length).toBeGreaterThan(0);
      expect(form.getAllByText(/^Overridable fields/i).length).toBeGreaterThan(0);
      cleanup();
    }
  });

  it('REQ-WEB-009 Q-345 saving an untouched outbound channel sends no filenameHook', async () => {
    const out: ChannelRow = {
      ...sftp,
      id: 'c2',
      code: 'GLOBEX-OUT',
      direction: 'OUT',
      settings: {
        host: 'sftp.globex.test',
        username: 'acme',
        hostKeys: [`SHA256:${'a'.repeat(43)}`],
        outboundPath: '/in',
      },
      scheduleCron: null,
    };
    const developer: Role = 'DEVELOPER';
    render(
      <TenantProviders tenant="acme" role={developer}>
        <ChannelsScreen channels={[out]} egressAddresses={[]} schemas={schemas.channels} />
      </TenantProviders>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit GLOBEX-OUT' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertChannel']));
    const { input } = (calls[0]?.variables ?? {}) as {
      input: { settings: Record<string, unknown> };
    };
    expect(input.settings).toMatchObject(out.settings as Record<string, unknown>);
    expect(input.settings).not.toHaveProperty('filenameHook');
  });

  it('REQ-WEB-009 Q-440 saving an untouched http-out channel sends no successCodes', async () => {
    const out: ChannelRow = {
      ...sftp,
      id: 'c3',
      code: 'GLOBEX-HTTP',
      direction: 'OUT',
      type: 'http-out',
      settings: { url: 'https://edi.globex.test/in' },
      scheduleCron: null,
    };
    const developer: Role = 'DEVELOPER';
    render(
      <TenantProviders tenant="acme" role={developer}>
        <ChannelsScreen channels={[out]} egressAddresses={[]} schemas={schemas.channels} />
      </TenantProviders>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit GLOBEX-HTTP' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertChannel']));
    const { input } = (calls[0]?.variables ?? {}) as {
      input: { settings: Record<string, unknown> };
    };
    expect(input.settings).toMatchObject({ url: 'https://edi.globex.test/in' });
    // SPEC-Q-440: absent means 2xx; an untouched list is not sent as [] (which fails min(1)).
    expect(input.settings).not.toHaveProperty('successCodes');
  });

  it('REQ-WEB-009 Q-345 saving an untouched envelope profile sends no overrideHook (SPEC-Q-440)', async () => {
    renderPartners('DEVELOPER');
    const user = userEvent.setup();
    const dialog = await openPartnerTab(user, 'Envelope profiles');
    const form = within(dialog.getByRole('form', { name: 'X12 envelope profile' }));
    await user.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertEnvelopeProfile']));
    const { input } = (calls[0]?.variables ?? {}) as {
      input: { settings: Record<string, unknown> };
    };
    expect(input.settings).not.toHaveProperty('overrideHook');
    // SPEC-Q-440: an optional list without rows is left out under Q-440's decision, like an empty
    // optional record (Q-345).
    expect(input.settings).toEqual({ editype: 'x12', senderId: 'ACME' });
  });
});

describe('REQ-WEB-004 partner groups (AC4)', () => {
  beforeEach(() => {
    responses.UpsertPartnerGroup = {
      upsertPartnerGroup: { partnerGroup: { id: 'g-new' }, errors: [] },
    };
  });

  it('REQ-WEB-004 the Groups tab adds and removes the partner through upsertPartnerGroup', async () => {
    renderPartners('DEVELOPER', { partners: [partner, globex2], groups: [retail, wholesale] });
    const user = userEvent.setup();
    const dialog = await openPartnerTab(user, 'Groups');
    const form = within(dialog.getByRole('form', { name: 'Groups of GLOBEX' }));
    expect((form.getByLabelText('Retail (RETAIL)') as HTMLInputElement).checked).toBe(true);
    await user.click(form.getByLabelText('Retail (RETAIL)'));
    await user.click(form.getByLabelText('Wholesale (WHOLESALE)'));
    await user.click(form.getByRole('button', { name: 'Save groups' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls).toEqual([
      {
        op: 'UpsertPartnerGroup',
        variables: { input: { id: 'g1', code: 'RETAIL', name: 'Retail', memberIds: ['p2'] } },
      },
      {
        op: 'UpsertPartnerGroup',
        variables: {
          input: { id: 'g2', code: 'WHOLESALE', name: 'Wholesale', memberIds: ['p2', 'p1'] },
        },
      },
    ]);
    expect(await form.findByText('Groups saved')).toBeTruthy();
    expect(refresh).toHaveBeenCalled();
  });

  it('REQ-WEB-004 a group is created in the group dialog and the list shows it', async () => {
    const { rerender } = renderPartners('DEVELOPER', {
      partners: [partner, globex2],
      groups: [retail],
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New group' }));
    const dialog = within(screen.getByRole('dialog', { name: 'New group' }));
    await user.type(dialog.getByLabelText('Code'), 'WHOLESALE');
    await user.type(dialog.getByLabelText('Name'), 'Wholesale');
    await user.click(await dialog.findByRole('button', { name: 'Add Initech (INITECH)' }));
    expect((dialog.getByLabelText('Initech (INITECH)') as HTMLInputElement).checked).toBe(true);
    await user.click(dialog.getByRole('button', { name: 'Save group' }));
    await waitFor(() => expect(sent().map((c) => c.op)).toEqual(['UpsertPartnerGroup']));
    expect(sent()[0]?.variables).toEqual({
      input: { code: 'WHOLESALE', name: 'Wholesale', memberIds: ['p2'] },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(refresh).toHaveBeenCalled();
    rerender({ partners: [partner, globex2], groups: [retail, wholesale] });
    const list = screen.getByRole('region', { name: 'Partner groups' });
    expect(list.textContent).toContain('Wholesale (WHOLESALE): 1 members');
  });

  it('REQ-WEB-004 a group is edited in the group dialog with its members kept', async () => {
    renderPartners('DEVELOPER', { partners: [partner, globex2], groups: [retail] });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit group RETAIL' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Edit group RETAIL' }));
    expect((dialog.getByLabelText('Globex (GLOBEX)') as HTMLInputElement).checked).toBe(true);
    await user.clear(dialog.getByLabelText('Name'));
    await user.type(dialog.getByLabelText('Name'), 'Retail buyers');
    await user.click(dialog.getByRole('button', { name: 'Save group' }));
    await waitFor(() => expect(sent().map((c) => c.op)).toEqual(['UpsertPartnerGroup']));
    expect(sent()[0]?.variables).toEqual({
      input: { id: 'g1', code: 'RETAIL', name: 'Retail buyers', memberIds: ['p1', 'p2'] },
    });
  });

  it('REQ-API-004 a UserError on the group code shows inline', async () => {
    responses.UpsertPartnerGroup = {
      upsertPartnerGroup: {
        partnerGroup: null,
        errors: [{ field: ['input', 'code'], code: 'CONFIG_INVALID', message: 'Code is taken' }],
      },
    };
    renderPartners('DEVELOPER', { partners: [partner, globex2], groups: [retail] });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit group RETAIL' }));
    await user.click(screen.getByRole('button', { name: 'Save group' }));
    const alert = await screen.findByText('Code is taken');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(screen.getByLabelText('Code').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('WP-530 partner groups with no members and the member picker', () => {
  beforeEach(() => {
    responses.UpsertPartnerGroup = {
      upsertPartnerGroup: { partnerGroup: { id: 'g-new' }, errors: [] },
    };
  });

  it('WP-530 AC4 the Partners screen lists a group with no members and opens it', async () => {
    renderPartners('DEVELOPER', {
      partners: [partner, globex2],
      groups: [group('g3', 'EMPTY', 'Empty', []), retail],
    });
    const list = screen.getByRole('region', { name: 'Partner groups' });
    expect(list.textContent).toContain('Empty (EMPTY): 0 members');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit group EMPTY' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Edit group EMPTY' }));
    expect(dialog.getByText('No members.')).toBeTruthy();
    expect(dialog.queryAllByRole('checkbox')).toEqual([]);
  });

  it('WP-530 AC4 the group dialog saves a group with no members', async () => {
    renderPartners('DEVELOPER', { partners: [partner, globex2], groups: [retail] });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New group' }));
    const dialog = within(screen.getByRole('dialog', { name: 'New group' }));
    await user.type(dialog.getByLabelText('Code'), 'EMPTY');
    await user.type(dialog.getByLabelText('Name'), 'Empty');
    await user.click(dialog.getByRole('button', { name: 'Save group' }));
    await waitFor(() => expect(sent().map((c) => c.op)).toEqual(['UpsertPartnerGroup']));
    expect(sent()[0]?.variables).toEqual({
      input: { code: 'EMPTY', name: 'Empty', memberIds: [] },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(refresh).toHaveBeenCalled();
  });

  it('WP-530 AC5 the group dialog may remove every member of a group', async () => {
    renderPartners('DEVELOPER', { partners: [partner, globex2], groups: [retail] });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit group RETAIL' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByLabelText('Globex (GLOBEX)'));
    await user.click(dialog.getByLabelText('Initech (INITECH)'));
    await user.click(dialog.getByRole('button', { name: 'Save group' }));
    await waitFor(() => expect(sent().map((c) => c.op)).toEqual(['UpsertPartnerGroup']));
    expect(sent()[0]?.variables).toEqual({
      input: { id: 'g1', code: 'RETAIL', name: 'Retail', memberIds: [] },
    });
  });

  it('WP-530 AC5 the Groups tab removes the last member of a group', async () => {
    renderPartners('DEVELOPER', {
      partners: [partner, globex2],
      groups: [retail, group('g3', 'SOLO', 'Solo', ['p1'])],
    });
    const user = userEvent.setup();
    const dialog = await openPartnerTab(user, 'Groups');
    await user.click(dialog.getByLabelText('Solo (SOLO)'));
    await user.click(dialog.getByRole('button', { name: 'Save groups' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      op: 'UpsertPartnerGroup',
      variables: { input: { id: 'g3', code: 'SOLO', name: 'Solo', memberIds: [] } },
    });
    expect(await dialog.findByText('Groups saved')).toBeTruthy();
    expect(dialog.queryByRole('alert')).toBeNull();
  });

  it('WP-530 AC6 the member picker searches partners instead of loading a fixed set', async () => {
    renderPartners('DEVELOPER', { partners: [partner, globex2], groups: [retail] });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New group' }));
    const dialog = within(screen.getByRole('dialog', { name: 'New group' }));
    await dialog.findByRole('button', { name: 'Add Globex (GLOBEX)' });
    expect(calls).toEqual([{ op: 'ConfigMemberPicker', variables: { search: undefined } }]);
    responses.ConfigMemberPicker = pickerPage([{ id: 'p250', code: 'P250', name: 'Partner 250' }]);
    await user.type(dialog.getByLabelText('Find partners'), 'P250');
    await user.click(await dialog.findByRole('button', { name: 'Add Partner 250 (P250)' }));
    expect(calls.at(-1)).toEqual({ op: 'ConfigMemberPicker', variables: { search: 'P250' } });
    expect(dialog.queryByRole('button', { name: 'Add Globex (GLOBEX)' })).toBeNull();
    // Enter in the search box searches; it does not save the group.
    await user.type(dialog.getByLabelText('Find partners'), '{Enter}');
    await user.type(dialog.getByLabelText('Code'), 'FAR');
    await user.type(dialog.getByLabelText('Name'), 'Far');
    await user.click(dialog.getByRole('button', { name: 'Save group' }));
    await waitFor(() => expect(sent().map((c) => c.op)).toEqual(['UpsertPartnerGroup']));
    expect(sent()[0]?.variables).toEqual({
      input: { code: 'FAR', name: 'Far', memberIds: ['p250'] },
    });
  });

  it('WP-530 AC6 the member picker pages through partners with More partners', async () => {
    responses.ConfigMemberPicker = pickerPage(
      [allPartners[0] as (typeof allPartners)[0]],
      'c1',
      true,
    );
    renderPartners('DEVELOPER', { partners: [partner, globex2], groups: [] });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New group' }));
    const dialog = within(screen.getByRole('dialog', { name: 'New group' }));
    await dialog.findByRole('button', { name: 'Add Globex (GLOBEX)' });
    expect(dialog.getByRole('status').textContent).toBe('1 partners to add, more available.');
    responses.ConfigMemberPicker = pickerPage([allPartners[1] as (typeof allPartners)[0]], 'c2');
    await user.click(dialog.getByRole('button', { name: 'More partners' }));
    await dialog.findByRole('button', { name: 'Add Initech (INITECH)' });
    expect(dialog.getByRole('button', { name: 'Add Globex (GLOBEX)' })).toBeTruthy();
    expect(calls.at(-1)).toEqual({
      op: 'ConfigMemberPicker',
      variables: { search: undefined, after: 'c1' },
    });
    expect(dialog.queryByRole('button', { name: 'More partners' })).toBeNull();
  });

  it('WP-530 the member picker offers only partners that are not already members', async () => {
    renderPartners('DEVELOPER', { partners: [partner, globex2], groups: [wholesale] });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit group WHOLESALE' }));
    const dialog = within(screen.getByRole('dialog'));
    await dialog.findByRole('button', { name: 'Add Globex (GLOBEX)' });
    expect(dialog.queryByRole('button', { name: 'Add Initech (INITECH)' })).toBeNull();
    // An unchecked member stays listed, so the change can be undone.
    await user.click(dialog.getByLabelText('Initech (INITECH)'));
    expect((dialog.getByLabelText('Initech (INITECH)') as HTMLInputElement).checked).toBe(false);
    await user.click(dialog.getByLabelText('Initech (INITECH)'));
    await user.click(dialog.getByRole('button', { name: 'Add Globex (GLOBEX)' }));
    await user.click(dialog.getByRole('button', { name: 'Save group' }));
    await waitFor(() => expect(sent().map((c) => c.op)).toEqual(['UpsertPartnerGroup']));
    expect(sent()[0]?.variables).toEqual({
      input: { id: 'g2', code: 'WHOLESALE', name: 'Wholesale', memberIds: ['p2', 'p1'] },
    });
  });
});

describe('REQ-WEB-004 delete partner (Q-074)', () => {
  it('REQ-WEB-004 delete calls deletePartner and closes on success', async () => {
    responses.DeletePartner = { deletePartner: { deletedId: 'p1', errors: [] } };
    renderPartners('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete GLOBEX' }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete GLOBEX' }),
    );
    await waitFor(() => expect(calls).toEqual([{ op: 'DeletePartner', variables: { id: 'p1' } }]));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(refresh).toHaveBeenCalled();
  });

  it('REQ-WEB-004 the API refusal to delete a referenced partner is shown (Q-074)', async () => {
    responses.DeletePartner = {
      deletePartner: {
        deletedId: null,
        errors: [
          { field: null, code: 'CONFIG_INVALID', message: 'GLOBEX is used by route GLOBEX-ORDERS' },
        ],
      },
    };
    renderPartners('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete GLOBEX' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Delete partner GLOBEX' }));
    await user.click(dialog.getByRole('button', { name: 'Delete GLOBEX' }));
    expect((await dialog.findByRole('alert')).textContent).toBe(
      'GLOBEX is used by route GLOBEX-ORDERS',
    );
    expect(calls.map((c) => c.op)).toEqual(['DeletePartner']);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
  });
});

/** Disabled itself or inside a disabled fieldset (happy-dom does not apply `:disabled` there). */
function isDisabled(el: HTMLElement): boolean {
  if ((el as HTMLInputElement).disabled) return true;
  for (let up = el.parentElement; up; up = up.parentElement) {
    if (up instanceof HTMLFieldSetElement && up.disabled) return true;
  }
  return false;
}

describe('REQ-WEB-004 partner tabs read-only below developer (AC10)', () => {
  for (const role of ['OPERATOR', 'VIEWER'] as const) {
    it(`REQ-WEB-004 ${role} sees the Groups tab read-only`, async () => {
      renderPartners(role, { partners: [partner, globex2], groups: [retail, wholesale] });
      const dialog = await openPartnerTab(userEvent.setup(), 'Groups', 'View');
      const form = within(dialog.getByRole('form', { name: 'Groups of GLOBEX' }));
      for (const box of form.getAllByRole('checkbox')) expect(isDisabled(box)).toBe(true);
      expect((form.getByLabelText('Retail (RETAIL)') as HTMLInputElement).checked).toBe(true);
      expect(dialog.queryByRole('button', { name: /Save/ })).toBeNull();
    });

    it(`REQ-WEB-004 ${role} sees the Envelope profiles tab read-only`, async () => {
      renderPartners(role);
      const dialog = await openPartnerTab(userEvent.setup(), 'Envelope profiles', 'View');
      const form = within(dialog.getByRole('form', { name: 'X12 envelope profile' }));
      const sender = form.getByLabelText(/^Sender id/) as HTMLInputElement;
      expect(sender.value).toBe('ACME');
      expect(isDisabled(sender)).toBe(true);
      expect(dialog.queryByRole('button', { name: /Save|Add envelope profile/ })).toBeNull();
      expect(dialog.queryByLabelText('Editype')).toBeNull();
    });
  }
});

// WP-910 AC3 (REQ-WEB-009): the channel form's help link follows the selected type and direction
// to its generated reference anchor; the partner and envelope profile forms link their references.
describe('WP-910 AC3 help links on the channel, partner and envelope forms', () => {
  const help = (scope: ReturnType<typeof within>, topic: RegExp) =>
    scope.getByRole('link', { name: topic }).getAttribute('href');

  it('WP-910 AC3 REQ-WEB-009 the new channel form links the reference of the selected type and direction', async () => {
    renderChannels('ADMIN');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New channel' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.selectOptions(dialog.getByLabelText('Direction'), 'IN');
    await user.selectOptions(dialog.getByLabelText('Type'), 'sftp');
    expect(help(dialog, /inbound sftp channel settings/i)).toBe(
      '/docs/reference/channels/sftp.html#sftp-in',
    );
    await user.selectOptions(dialog.getByLabelText('Direction'), 'OUT');
    await user.selectOptions(dialog.getByLabelText('Type'), 's3');
    expect(help(dialog, /outbound s3 channel settings/i)).toBe(
      '/docs/reference/channels/s3.html#s3-out',
    );
    expect(dialog.queryByRole('link', { name: /inbound sftp/i })).toBeNull();
  });

  it('WP-910 AC3 AC6 a viewer opening a channel gets the same reference link', async () => {
    renderChannels('VIEWER');
    await userEvent.setup().click(screen.getByRole('button', { name: 'View GLOBEX-SFTP' }));
    expect(help(within(screen.getByRole('dialog')), /inbound sftp channel settings/i)).toBe(
      '/docs/reference/channels/sftp.html#sftp-in',
    );
  });

  it('WP-910 AC3 the partner form links the partner attributes reference and each envelope profile its editype', async () => {
    renderPartners('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New partner' }));
    expect(help(within(screen.getByRole('dialog')), /partner settings/i)).toBe(
      '/docs/reference/partner-attributes.html#partner-attributes',
    );
    await user.keyboard('{Escape}');
    const dialog = await openPartnerTab(user, 'Envelope profiles');
    expect(help(dialog, /X12 envelope settings/i)).toBe('/docs/reference/envelopes.html#x12');
  });
});
