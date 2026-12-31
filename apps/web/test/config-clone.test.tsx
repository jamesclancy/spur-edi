// @vitest-environment happy-dom
// WP-827: Clone on the partner, channel and route item pages (REQ-WEB-012).
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFormRegistry } from '../scripts/form-registry';
import { ChannelItem, type ChannelRow } from '../src/components/config/channels-screen';
import { PartnerItem, type PartnerRow } from '../src/components/config/partners-screen';
import { RouteItem } from '../src/components/config/routes-screen';
import { TenantProviders } from '../src/components/providers';
import { buildFormSchemas } from '../src/lib/form-schemas';
import { operationName } from '../src/lib/graphql';
import { choices, route } from './routing-fixture';

const refresh = vi.fn();
const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push }),
  usePathname: () => '/t/acme/config/channels/c1',
  useSearchParams: () => new URLSearchParams(),
}));

const calls: { op: string | undefined; variables: Record<string, unknown> }[] = [];
let responses: Record<string, unknown> = {};
vi.mock('../src/components/client-graphql', () => ({
  clientQuery: vi.fn(
    async (doc: { toString(): string }, _tenant: string, variables: Record<string, unknown>) => {
      const op = operationName(doc);
      calls.push({ op, variables });
      return responses[op ?? ''];
    },
  ),
}));

beforeEach(() => {
  calls.length = 0;
  refresh.mockClear();
  push.mockClear();
  responses = {
    UpsertPartner: { upsertPartner: { partner: { id: 'p-new' }, errors: [] } },
    UpsertChannel: { upsertChannel: { channel: { id: 'c-new' }, errors: [] } },
    UpsertRoute: { upsertRoute: { route: { id: 'r-new' }, errors: [] } },
  };
});
afterEach(cleanup);

const wrap = (role: Role, node: React.ReactNode, scoped = false) =>
  render(
    <TenantProviders tenant="acme" role={role} scoped={scoped}>
      <main>{node}</main>
    </TenantProviders>,
  );

const schemas = buildFormSchemas(createFormRegistry(), {
  envelopeProfileSettings: envelopeProfileSettingsSchema,
  partnerAttributes: partnerAttributesSchema,
});

const partner: PartnerRow = {
  id: 'p1',
  code: 'GLOBEX',
  name: 'Globex',
  isSelf: false,
  active: true,
  ackSlaMinutes: 60,
  archivedAt: null,
  attributes: {},
  identifiers: [{ standard: 'X12', qualifier: 'ZZ', value: 'GLOBEX' }],
  groups: [{ id: 'g1', code: 'RETAIL', name: 'Retail' }],
  envelopeProfiles: [],
};

const channel: ChannelRow = {
  archivedAt: null,
  id: 'c1',
  code: 'GLOBEX-SFTP',
  name: 'Globex SFTP',
  direction: 'IN',
  type: 'sftp',
  settings: {
    host: 'sftp.globex.test',
    port: 2222,
    username: 'acme',
    hostKeys: [`SHA256:${'a'.repeat(43)}`],
    inboundPath: '/out',
  },
  hasSecret: true,
  scheduleCron: '*/5 * * * *',
  timezone: 'UTC',
  filenameTemplate: null,
  archive: false,
  active: true,
  lastSuccessAt: null,
};

const partnerItem = (role: Role, scoped = false) =>
  wrap(
    role,
    <PartnerItem
      partner={partner}
      groups={[]}
      partnerSchema={schemas.partner}
      envelopeSchemas={schemas.envelope}
    />,
    scoped,
  );
const channelItem = (role: Role, scoped = false) =>
  wrap(role, <ChannelItem channel={channel} schemas={schemas.channels} />, scoped);
const routeItem = (role: Role, scoped = false) =>
  wrap(role, <RouteItem route={route} choices={choices} />, scoped);

const value = (el: HTMLElement) => (el as HTMLInputElement).value;

/** Axe on the open dialog: Radix hides the page behind it, which happy-dom cannot make inert. */
async function seriousAxe() {
  const result = await axe.run(screen.getByRole('dialog'), {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    // happy-dom has no layout, so contrast is checked by the Playwright axe run.
    rules: { 'color-contrast': { enabled: false } },
  });
  return result.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`);
}

describe('WP-827 clone a channel (AC1)', () => {
  it('REQ-WEB-012 REQ-CH-004 AC1 the create form has the settings except code, name, host, user, paths and secrets', async () => {
    channelItem('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Clone GLOBEX-SFTP' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Clone channel GLOBEX-SFTP' }));
    expect(dialog.getByText(/Inbound sftp channel/)).toBeTruthy();
    for (const label of [/^Code/, /^Name/, /^Host/, /^Username/, /^Inbound path/]) {
      expect(value(dialog.getByLabelText(label))).toBe('');
    }
    expect(value(dialog.getByLabelText(/^Port/))).toBe('2222');
    expect(value(dialog.getByLabelText(/^Schedule/))).toBe('*/5 * * * *');
    // Secrets are not part of the create form and the clone has none.
    expect(dialog.queryByLabelText(/Password|Private key|Passphrase/)).toBeNull();
    expect(dialog.getByText(/No secret is copied/)).toBeTruthy();

    await user.type(dialog.getByLabelText(/^Code/), 'INITECH-SFTP');
    await user.type(dialog.getByLabelText(/^Name/), 'Initech SFTP');
    await user.type(dialog.getByLabelText(/^Host/), 'sftp.initech.test');
    await user.type(dialog.getByLabelText(/^Username/), 'acme2');
    await user.type(dialog.getByLabelText(/^Inbound path/), '/in');
    await user.click(dialog.getByRole('button', { name: 'Add host keys' }));
    await user.type(dialog.getByLabelText(/^Host keys 1/), `SHA256:${'b'.repeat(43)}`);
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertChannel']));
    const input = calls[0]?.variables.input as Record<string, unknown>;
    expect(input.id).toBeUndefined();
    expect(input).toMatchObject({
      code: 'INITECH-SFTP',
      type: 'sftp',
      direction: 'IN',
      settings: { host: 'sftp.initech.test', port: 2222, username: 'acme2', inboundPath: '/in' },
    });
    expect(JSON.stringify(input)).not.toContain('sftp.globex.test');
    expect(push).toHaveBeenCalledWith('/t/acme/config/channels/c-new');
  });

  it('REQ-WEB-007 AC5 axe finds no serious issue on the filled channel clone form', async () => {
    channelItem('DEVELOPER');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Clone GLOBEX-SFTP' }));
    expect(await seriousAxe()).toEqual([]);
  });
});

describe('WP-827 clone a partner (AC2)', () => {
  it('REQ-WEB-012 AC2 saving the cloned partner creates a new partner and leaves the source alone', async () => {
    partnerItem('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Clone GLOBEX' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Clone partner GLOBEX' }));
    expect(value(dialog.getByLabelText(/^Code/))).toBe('');
    expect(value(dialog.getByLabelText(/^Name/))).toBe('');
    expect(value(dialog.getByLabelText(/^Ack sla minutes/))).toBe('60');
    expect(dialog.queryByLabelText(/^Value/)).toBeNull(); // no identifier rows
    await user.type(dialog.getByLabelText(/^Code/), 'INITECH');
    await user.type(dialog.getByLabelText(/^Name/), 'Initech');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertPartner']));
    const input = calls[0]?.variables.input as Record<string, unknown>;
    expect(input.id).toBeUndefined();
    expect(input).toMatchObject({ code: 'INITECH', name: 'Initech', ackSlaMinutes: 60 });
    expect(input.identifiers).toEqual([]);
    expect(push).toHaveBeenCalledWith('/t/acme/config/partners/p-new');
    // The source's page still shows the source.
    expect(screen.getByRole('heading', { level: 1, name: 'Partner GLOBEX' })).toBeTruthy();
    expect(partner.identifiers).toHaveLength(1);
  });

  it('REQ-WEB-007 AC5 axe finds no serious issue on the filled partner clone form', async () => {
    partnerItem('DEVELOPER');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Clone GLOBEX' }));
    expect(await seriousAxe()).toEqual([]);
  });
});

describe('WP-827 clone a route (AC3)', () => {
  it('REQ-WEB-012 AC3 the cloned route keeps its legs on the same channels and partners', async () => {
    routeItem('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Clone GLOBEX-ORDERS' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Clone route GLOBEX-ORDERS' }));
    expect(value(dialog.getByLabelText(/^Code/))).toBe('');
    const inLeg = within(dialog.getByRole('group', { name: 'Inbound legs 1' }));
    expect(value(inLeg.getByLabelText(/^Channel/))).toBe('SFTP-IN');
    const outLeg = within(dialog.getByRole('group', { name: 'Outbound legs 1' }));
    expect(value(outLeg.getByLabelText(/^Channel/))).toBe('AS2-OUT');
    expect(value(outLeg.getByLabelText(/^To partner/))).toBe('GLOBEX');
    await user.type(dialog.getByLabelText(/^Code/), 'INITECH-ORDERS');
    await user.type(dialog.getByLabelText(/^Name/), 'Initech orders');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toEqual(['UpsertRoute']));
    const input = calls[0]?.variables.input as {
      id?: string;
      inbound: Record<string, unknown>[];
      outbound: Record<string, unknown>[];
    };
    expect(input.id).toBeUndefined();
    expect(input.inbound).toMatchObject([{ channelId: 'c-in', seq: 0 }]);
    expect(input.outbound).toMatchObject([
      { channelId: 'c-out', toPartnerId: 'p-globex', envelopeProfileId: 'e-1', seq: 0 },
    ]);
    expect(push).toHaveBeenCalledWith('/t/acme/config/routes/r-new');
  });

  it('REQ-WEB-012 AC3 a leg on a channel the choices do not list keeps it in the clone', async () => {
    const unlisted = {
      ...route,
      inbound: route.inbound.map((l) => ({ ...l, channel: { ...l.channel, id: 'c-old' } })),
    };
    wrap('DEVELOPER', <RouteItem route={unlisted} choices={choices} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Clone GLOBEX-ORDERS' }));
    const dialog = within(screen.getByRole('dialog'));
    const inLeg = within(dialog.getByRole('group', { name: 'Inbound legs 1' }));
    expect(value(inLeg.getByLabelText(/^Channel/))).toBe('Unlisted (id c-old)');
  });

  it('REQ-WEB-007 AC5 axe finds no serious issue on the filled route clone form', async () => {
    routeItem('DEVELOPER');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Clone GLOBEX-ORDERS' }));
    expect(await seriousAxe()).toEqual([]);
  });
});

describe('WP-827 archived items (WP-822)', () => {
  it('REQ-WEB-012 REQ-API-012 an archived partner has no Clone', () => {
    wrap(
      'DEVELOPER',
      <PartnerItem
        partner={{ ...partner, archivedAt: '2026-12-01T00:00:00Z' }}
        groups={[]}
        partnerSchema={schemas.partner}
        envelopeSchemas={schemas.envelope}
      />,
    );
    expect(screen.queryByRole('button', { name: /^Clone/ })).toBeNull();
  });

  it('REQ-WEB-012 REQ-API-012 a route clone leaves out legs on archived items and says so', async () => {
    const archived = {
      ...route,
      outbound: route.outbound.map((l) => ({
        ...l,
        channel: { ...l.channel, archivedAt: '2026-12-01T00:00:00Z' },
      })),
    };
    wrap('DEVELOPER', <RouteItem route={archived} choices={choices} />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Clone GLOBEX-ORDERS' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/1 leg on an archived channel or partner is left out/)).toBeTruthy();
    expect(dialog.queryByRole('group', { name: 'Outbound legs 1' })).toBeNull();
    expect(dialog.getByRole('group', { name: 'Inbound legs 1' })).toBeTruthy();
  });
});

describe('WP-827 Clone is hidden below Developer (AC5)', () => {
  for (const role of ['VIEWER', 'OPERATOR'] as const) {
    it(`REQ-WEB-004 AC5 a ${role.toLowerCase()} sees no Clone on the partner, channel and route pages`, () => {
      partnerItem(role);
      channelItem(role);
      routeItem(role);
      expect(screen.queryByRole('button', { name: /^Clone/ })).toBeNull();
    });
  }

  it('REQ-WEB-004 REQ-SEC-015 AC5 a partner-scoped developer sees no Clone', () => {
    partnerItem('DEVELOPER', true);
    channelItem('DEVELOPER', true);
    routeItem('DEVELOPER', true);
    expect(screen.queryByRole('button', { name: /^Clone/ })).toBeNull();
  });

  it('REQ-WEB-004 AC5 a developer and an admin see Clone on all three pages', () => {
    partnerItem('ADMIN');
    channelItem('DEVELOPER');
    routeItem('DEVELOPER');
    expect(screen.getAllByRole('button', { name: /^Clone/ })).toHaveLength(3);
  });
});
