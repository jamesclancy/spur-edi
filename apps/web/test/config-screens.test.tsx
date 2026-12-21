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
import { type PartnerRow, PartnersScreen } from '../src/components/config/partners-screen';
import { TenantProviders } from '../src/components/providers';
import { channelFormSchema } from '../src/lib/config-forms';
import { buildFormSchemas } from '../src/lib/form-schemas';
import { operationName } from '../src/lib/graphql';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  usePathname: () => '/t/acme/config/channels',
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

beforeEach(() => {
  calls.length = 0;
  refresh.mockClear();
  responses = {
    UpsertChannel: { upsertChannel: { channel: { id: 'c-new' }, errors: [] } },
    SetChannelSecret: { setChannelSecret: { channel: { id: 'c1', hasSecret: true }, errors: [] } },
    UpsertPartner: { upsertPartner: { partner: { id: 'p-new' }, errors: [] } },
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
  it('REQ-WEB-009 every registered channel type and direction gets a form with its fields', () => {
    const registry = createFormRegistry();
    const expected = registry.types().flatMap((t) => t.directions.map((d) => `${t.type}:${d}`));
    expect(schemas.channels.map((c) => `${c.type}:${c.direction.toLowerCase()}`)).toEqual(expected);
    expect(expected.length).toBeGreaterThanOrEqual(14);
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
    expect(Object.keys(schemas.envelope).sort()).toEqual(['EDIFACT', 'X12']);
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
  ackSlaMinutes: 60,
  attributes: {},
  identifiers: [{ standard: 'X12', qualifier: 'ZZ', value: 'GLOBEX' }],
  groups: [{ id: 'g1', code: 'RETAIL', name: 'Retail' }],
  envelopeProfiles: [{ id: 'e1', editype: 'X12', settings: { editype: 'x12', senderId: 'ACME' } }],
};

function renderPartners(role: Role) {
  render(
    <TenantProviders tenant="acme" role={role}>
      <PartnersScreen
        partners={[partner]}
        pageInfo={{ hasNextPage: false }}
        groups={[{ id: 'g1', code: 'RETAIL', name: 'Retail', memberIds: ['p1'] }]}
        allPartners={[{ id: 'p1', code: 'GLOBEX', name: 'Globex' }]}
        partnerSchema={schemas.partner}
        envelopeSchemas={schemas.envelope}
      />
    </TenantProviders>,
  );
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
