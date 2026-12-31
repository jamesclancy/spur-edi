// @vitest-environment happy-dom
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import type { Role } from '@spur/ui';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createFormRegistry } from '../scripts/form-registry';
import { ChannelItem, type ChannelRow } from '../src/components/config/channels-screen';
import { CodeListItem } from '../src/components/config/code-lists-screen';
import { PartnerItem, type PartnerRow } from '../src/components/config/partners-screen';
import { RouteItem } from '../src/components/config/routes-screen';
import { RuleItem } from '../src/components/config/translations-screen';
import { TenantProviders } from '../src/components/providers';
import type { CodeListRow } from '../src/lib/code-lists';
import { buildFormSchemas } from '../src/lib/form-schemas';
import type { RuleRow } from '../src/lib/rule-forms';
import { choices, route } from './routing-fixture';

// The config item pages are server-rendered with the stored record. Until the browser hydrates
// them (a slow first compile in `next dev`, a slow link, or a dev server that refuses the page's
// origin) the server HTML is all the user sees, so it must already carry the stored values.

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => '/t/globex/config',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('../src/components/client-graphql', () => ({ clientQuery: vi.fn() }));

const schemas = buildFormSchemas(createFormRegistry(), {
  envelopeProfileSettings: envelopeProfileSettingsSchema,
  partnerAttributes: partnerAttributesSchema,
});

// The bug report's partner: no ack SLA of its own and no attributes.
const partner: PartnerRow = {
  archivedAt: null,
  id: '01940000-0000-7000-8000-000000002003',
  code: 'BIGBOX',
  name: 'BigBox',
  isSelf: false,
  active: true,
  ackSlaMinutes: null,
  attributes: {},
  identifiers: [{ standard: 'x12', qualifier: 'ZZ', value: 'globex-bigbox' }],
  groups: [{ id: 'g1', code: 'TRADING', name: 'Trading partners' }],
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

const rule: RuleRow = {
  archivedAt: null,
  id: 't-2',
  fromEditype: 'EDIFACT',
  fromMessageType: 'ORDERS',
  alt: '',
  fromPartner: { id: 'p-globex' },
  fromGroup: null,
  toPartner: null,
  toGroup: null,
  mapping: { id: 'm-1' },
  pinnedVersion: { id: 'mv-1' },
  priority: 7,
  active: true,
};

const codeList: CodeListRow = {
  archivedAt: null,
  id: 'cl-1',
  code: 'UOM',
  name: 'Units of measure',
  columns: ['x12', 'edifact'],
  updatedAt: '2026-12-01T10:00:00Z',
};

type Expected = [label: RegExp, value: string | boolean][];

const pages: { page: string; node: React.ReactNode; fields: Expected }[] = [
  {
    page: 'partner',
    node: (
      <PartnerItem
        partner={partner}
        groups={[]}
        partnerSchema={schemas.partner}
        envelopeSchemas={schemas.envelope}
      />
    ),
    fields: [
      [/^Code/, 'BIGBOX'],
      [/^Name/, 'BigBox'],
      [/^Active/, true],
      [/^Is self/, false],
      [/^Value/, 'globex-bigbox'],
    ],
  },
  {
    page: 'channel',
    node: <ChannelItem channel={channel} schemas={schemas.channels} />,
    fields: [
      [/^Code/, 'GLOBEX-SFTP'],
      [/^Name/, 'Globex SFTP'],
      [/^Host/, 'sftp.globex.test'],
    ],
  },
  {
    page: 'route',
    node: <RouteItem route={route} choices={choices} />,
    fields: [
      [/^Code/, 'GLOBEX-ORDERS'],
      [/^Name/, 'Globex orders'],
      [/^Window seconds/, '300'],
    ],
  },
  {
    page: 'translation rule',
    node: <RuleItem rule={rule} choices={choices} />,
    fields: [
      [/^From message type/, 'ORDERS'],
      [/^Priority/, '7'],
    ],
  },
  {
    page: 'code list',
    node: <CodeListItem list={codeList} entries={[]} pageInfo={{ hasNextPage: false }} />,
    fields: [
      [/^Code/, 'UOM'],
      [/^Name/, 'Units of measure'],
    ],
  },
];

/** The server HTML as the browser shows it before hydration; no React runs on it. */
function serverHtml(role: Role, node: React.ReactNode): HTMLElement {
  const html = renderToString(
    <TenantProviders tenant="globex" role={role}>
      {node}
    </TenantProviders>,
  );
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
}

function field(root: HTMLElement, label: RegExp): HTMLInputElement {
  const matches = [...root.querySelectorAll('label')].filter((l) =>
    label.test(l.textContent ?? ''),
  );
  const target = matches[0]?.getAttribute('for');
  const el = target ? root.querySelector(`[id="${target}"]`) : null;
  if (!el) throw new Error(`no field labelled ${label}`);
  return el as HTMLInputElement;
}

describe('config item pages render stored values on the server (Q-140)', () => {
  for (const { page, node, fields } of pages) {
    for (const role of ['DEVELOPER', 'VIEWER'] as const) {
      it(`REQ-WEB-004 REQ-WEB-009 the ${page} item page HTML shows the stored ${page} to a ${role.toLowerCase()}`, () => {
        const root = serverHtml(role, node);
        for (const [label, want] of fields) {
          const el = field(root, label);
          if (typeof want === 'boolean') expect(el.checked, String(label)).toBe(want);
          else expect(el.value, String(label)).toBe(want);
        }
      });
    }
  }
});
