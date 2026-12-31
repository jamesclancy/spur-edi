// @vitest-environment happy-dom
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFormRegistry } from '../scripts/form-registry';
import {
  ChannelItem,
  type ChannelRow,
  ChannelsScreen,
} from '../src/components/config/channels-screen';
import { CountersScreen } from '../src/components/config/counters-screen';
import {
  PartnerItem,
  type PartnerRow,
  PartnersScreen,
} from '../src/components/config/partners-screen';
import { TenantProviders } from '../src/components/providers';
import { buildFormSchemas } from '../src/lib/form-schemas';
import { operationName } from '../src/lib/graphql';
import './routing-fixture';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  usePathname: () => '/t/acme/config/counters',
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
  responses = {
    ResetCounter: {
      resetCounter: { counter: { key: 'ctl:x12:isa:p1', value: '0' }, errors: [] },
    },
    UpsertPartner: { upsertPartner: { partner: { id: 'p1' }, errors: [] } },
    UpsertChannel: { upsertChannel: { channel: { id: 'c1' }, errors: [] } },
  };
});
afterEach(cleanup);

const wrap = (role: Role, node: React.ReactNode) =>
  render(
    <TenantProviders tenant="acme" role={role}>
      {node}
    </TenantProviders>,
  );

/** Disabled itself or inside a disabled fieldset (happy-dom does not apply `:disabled` there). */
const isDisabled = (el: HTMLElement) =>
  (el as HTMLInputElement).disabled || el.closest('fieldset[disabled]') !== null;

const counters = [
  { key: 'ctl:x12:isa:p1', value: '4294967296' },
  { key: 'ctl:edifact:unb:p1', value: '17' },
];
const resets = () => calls.filter((c) => c.op === 'ResetCounter');

describe('Counters and state (AC9, AC10)', () => {
  it('REQ-CNT-002 AC9 an admin resets a counter only after typing its key', async () => {
    wrap('ADMIN', <CountersScreen counters={counters} />);
    expect(screen.getByRole('cell', { name: '4294967296' })).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Reset ctl:x12:isa:p1' }));
    const dialog = within(screen.getByRole('dialog'));
    const confirm = dialog.getByLabelText('Type ctl:x12:isa:p1 to confirm');
    await user.type(confirm, 'ctl:x12:isa');
    await user.click(dialog.getByRole('button', { name: 'Reset counter' }));
    expect(dialog.getByRole('alert').textContent).toBe('Type the counter key exactly to confirm');
    expect(confirm.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(confirm);
    expect(resets()).toHaveLength(0);

    await user.type(confirm, ':p1');
    await user.clear(dialog.getByLabelText('New value'));
    await user.type(dialog.getByLabelText('New value'), '100');
    await user.click(dialog.getByRole('button', { name: 'Reset counter' }));
    await waitFor(() => expect(resets()).toHaveLength(1));
    expect(resets()[0]?.variables).toEqual({
      key: 'ctl:x12:isa:p1',
      value: 100,
      confirm: 'ctl:x12:isa:p1',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(refresh).toHaveBeenCalled();
  });

  it('REQ-CNT-002 AC9 a value outside Int and an API error are shown on the form', async () => {
    responses.ResetCounter = {
      resetCounter: {
        counter: null,
        errors: [{ field: ['confirm'], code: 'CONFIG_INVALID', message: 'Type the counter key' }],
      },
    };
    wrap('ADMIN', <CountersScreen counters={counters} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Reset ctl:edifact:unb:p1' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.clear(dialog.getByLabelText('New value'));
    await user.type(dialog.getByLabelText('New value'), '4294967296');
    await user.type(dialog.getByLabelText(/to confirm$/), 'ctl:edifact:unb:p1');
    await user.click(dialog.getByRole('button', { name: 'Reset counter' }));
    expect(dialog.getByRole('alert').textContent).toBe('Enter a whole number from 0 to 2147483647');
    expect(resets()).toHaveLength(0);
    await user.clear(dialog.getByLabelText('New value'));
    await user.type(dialog.getByLabelText('New value'), '1');
    await user.click(dialog.getByRole('button', { name: 'Reset counter' }));
    expect((await dialog.findByRole('alert')).textContent).toBe('Type the counter key');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  for (const role of ['VIEWER', 'OPERATOR', 'DEVELOPER'] as const) {
    it(`REQ-WEB-004 REQ-CNT-002 Q-225 a ${role.toLowerCase()} sees counters without a reset control`, () => {
      wrap(role, <CountersScreen counters={counters} />);
      expect(screen.getByRole('cell', { name: 'ctl:edifact:unb:p1' })).toBeTruthy();
      expect(screen.getByRole('cell', { name: '4294967296' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Reset/ })).toBeNull();
      expect(screen.queryByRole('columnheader', { name: 'Actions' })).toBeNull();
    });
  }

  it('REQ-WEB-004 REQ-CNT-002 Q-225 an admin sees the reset control', () => {
    wrap('ADMIN', <CountersScreen counters={counters} />);
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reset ctl:edifact:unb:p1' })).toBeTruthy();
  });
});

const schemas = buildFormSchemas(createFormRegistry(), {
  envelopeProfileSettings: envelopeProfileSettingsSchema,
  partnerAttributes: partnerAttributesSchema,
});

const partner: PartnerRow = {
  archivedAt: null,
  id: 'p1',
  code: 'GLOBEX',
  name: 'Globex',
  isSelf: false,
  active: true,
  ackSlaMinutes: 60,
  attributes: {},
  identifiers: [{ standard: 'X12', qualifier: 'ZZ', value: 'GLOBEX' }],
  groups: [{ id: 'g1', code: 'RETAIL', name: 'Retail' }],
  envelopeProfiles: [],
};
const groups = [
  {
    id: 'g1',
    code: 'RETAIL',
    name: 'Retail',
    members: [
      { id: 'p1', code: 'GLOBEX', name: 'Globex' },
      { id: 'p2', code: 'INITECH', name: 'Initech' },
    ],
    memberIds: ['p1', 'p2'],
  },
];

const channel: ChannelRow = {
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

const partnerItem = (role: Role) =>
  wrap(
    role,
    <PartnerItem
      partner={partner}
      groups={groups}
      partnerSchema={schemas.partner}
      envelopeSchemas={schemas.envelope}
    />,
  );
const channelItem = (role: Role) =>
  wrap(role, <ChannelItem channel={channel} schemas={schemas.channels} />);

describe('Partner and channel item pages (AC12)', () => {
  it('REQ-WEB-004 AC12 a developer edits the partner on its item page', async () => {
    partnerItem('DEVELOPER');
    expect(screen.getByRole('heading', { level: 1, name: 'Partner GLOBEX' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Envelope profiles' })).toBeTruthy();
    const user = userEvent.setup();
    const name = screen.getByLabelText(/^Name/) as HTMLInputElement;
    expect(name.value).toBe('Globex');
    await user.clear(name);
    await user.type(name, 'Globex Corp');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toContain('UpsertPartner'));
    expect(calls[0]?.variables).toMatchObject({
      input: { id: 'p1', code: 'GLOBEX', name: 'Globex Corp' },
    });
    expect(refresh).toHaveBeenCalled();
  });

  it('REQ-WEB-004 AC12 a developer edits the channel on its item page', async () => {
    channelItem('DEVELOPER');
    expect(screen.getByRole('heading', { level: 1, name: 'Channel GLOBEX-SFTP' })).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.map((c) => c.op)).toContain('UpsertChannel'));
    expect(calls[0]?.variables).toMatchObject({
      input: { id: 'c1', code: 'GLOBEX-SFTP', type: 'sftp', direction: 'IN' },
    });
  });

  for (const role of ['VIEWER', 'OPERATOR'] as const) {
    it(`REQ-WEB-004 AC10 AC12 ${role.toLowerCase()} sees the partner item page read-only`, () => {
      partnerItem(role);
      expect(isDisabled(screen.getByLabelText(/^Name/))).toBe(true);
      expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
    });

    it(`REQ-WEB-004 AC10 AC12 ${role.toLowerCase()} sees the channel item page read-only`, () => {
      channelItem(role);
      expect(isDisabled(screen.getByLabelText(/^Name/))).toBe(true);
      expect(screen.queryByRole('button', { name: /Save|Set secret|Test connection/ })).toBeNull();
    });
  }

  it('REQ-WEB-004 AC12 partner and channel lists link each code to its item page', () => {
    wrap(
      'VIEWER',
      <>
        <PartnersScreen
          partners={[partner]}
          pageInfo={{ hasNextPage: false }}
          groups={groups}
          partnerSchema={schemas.partner}
          envelopeSchemas={schemas.envelope}
        />
        <ChannelsScreen channels={[channel]} egressAddresses={[]} schemas={schemas.channels} />
      </>,
    );
    expect(screen.getByRole('link', { name: 'GLOBEX' }).getAttribute('href')).toBe(
      '/t/acme/config/partners/p1',
    );
    expect(screen.getByRole('link', { name: 'GLOBEX-SFTP' }).getAttribute('href')).toBe(
      '/t/acme/config/channels/c1',
    );
  });
});
