// @vitest-environment happy-dom
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import {
  createLimitsRule,
  createMockWorld,
  createStubContext,
  FIXTURE_IDS,
  type PartnerRec,
  schema,
  type World,
} from '@spur/graphql';
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { graphql, parse, specifiedRules, validate } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFormRegistry } from '../scripts/form-registry';
import { PartnersScreen } from '../src/components/config/partners-screen';
import { TenantProviders } from '../src/components/providers';
import { ConfigPartnersQuery } from '../src/lib/config-documents';
import { buildFormSchemas } from '../src/lib/form-schemas';
import { serverQuery } from '../src/server/graphql';
import { loadPartnerGroups } from '../src/server/partner-groups';

// The Partners screen against the WP-008 mock API in process: every operation the screen and its
// loader send is validated with the API's default depth and cost limits (Q-075) and executed
// against the schema over one mock world, so saves show up on the next load.

const api = vi.hoisted(() => ({
  world: undefined as World | undefined,
  ops: [] as string[],
}));

async function execute(doc: { toString(): string }, variables: unknown): Promise<unknown> {
  const source = doc.toString();
  const errors = validate(schema, parse(source), [...specifiedRules, createLimitsRule()]);
  if (errors.length > 0) throw new Error(errors.map((e) => e.message).join('; '));
  api.ops.push(/\b(?:query|mutation)\s+(\w+)/.exec(source)?.[1] ?? '?');
  const result = await graphql({
    schema,
    source,
    variableValues: (variables ?? {}) as Record<string, unknown>,
    contextValue: createStubContext(api.world),
  });
  if (result.errors) throw new Error(result.errors.map((e) => e.message).join('; '));
  return result.data;
}

vi.mock('../src/server/graphql', () => ({
  serverQuery: (doc: { toString(): string }, variables: unknown) => execute(doc, variables),
}));
vi.mock('../src/components/client-graphql', () => ({
  clientQuery: (doc: { toString(): string }, _tenant: string, variables: unknown) =>
    execute(doc, variables),
}));
const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  usePathname: () => '/t/acme/config/partners',
  useSearchParams: () => new URLSearchParams(),
}));

const schemas = buildFormSchemas(createFormRegistry(), {
  envelopeProfileSettings: envelopeProfileSettingsSchema,
  partnerAttributes: partnerAttributesSchema,
});
const acme = FIXTURE_IDS.tenant[0] as string;
const DEVELOPER: Role = 'DEVELOPER';
const data = () => api.world?.data[acme] ?? (undefined as never);

/** The Partners page as the server renders it: one page of partners and every group. */
async function partnersPage() {
  const [page, groups] = await Promise.all([
    serverQuery(ConfigPartnersQuery, { first: 50 }, { tenant: 'acme' }),
    loadPartnerGroups('acme'),
  ]);
  return (
    <TenantProviders tenant="acme" role={DEVELOPER}>
      <PartnersScreen
        partners={page.partners.edges.map((e) => e.node)}
        pageInfo={page.partners.pageInfo}
        groups={groups}
        partnerSchema={schemas.partner}
        envelopeSchemas={schemas.envelope}
      />
    </TenantProviders>
  );
}

/** Renders the page, and reloads it as `router.refresh()` would after a save. */
async function renderPage() {
  const view = render(await partnersPage());
  return { reload: async () => view.rerender(await partnersPage()) };
}

const groupList = () => screen.getByRole('region', { name: 'Partner groups' });

/** Partners P001 to P247 after the three fixture partners, so the tenant has 250. */
function addPartners(): PartnerRec[] {
  const extra = Array.from({ length: 247 }, (_, i) => ({
    id: `b1000000-0000-4000-8000-${String(5000 + i).padStart(12, '0')}`,
    code: `P${String(i + 1).padStart(3, '0')}`,
    name: `Partner ${i + 1}`,
    isSelf: false,
    active: true,
    ackSlaMinutes: null,
    attributes: {},
    identifiers: [],
  }));
  data().partners.push(...extra);
  return data().partners;
}

beforeEach(() => {
  api.world = createMockWorld();
  api.ops.length = 0;
  refresh.mockClear();
});
afterEach(cleanup);

describe('WP-530 Partners screen against the mock API', () => {
  it('WP-530 AC4 the mock world group with no members is listed and opens', async () => {
    await renderPage();
    expect(groupList().textContent).toContain('Prospects (PROSPECTS): 0 members');
    expect(groupList().textContent).toContain('Retail buyers (RETAIL): 2 members');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit group PROSPECTS' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Edit group PROSPECTS' }));
    expect(dialog.getByText('No members.')).toBeTruthy();
  });

  it('WP-530 AC4 a group saved with no members stays listed and opens again', async () => {
    const page = await renderPage();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New group' }));
    const dialog = within(screen.getByRole('dialog', { name: 'New group' }));
    await user.type(dialog.getByLabelText('Code'), 'EMPTY');
    await user.type(dialog.getByLabelText('Name'), 'Empty');
    await user.click(dialog.getByRole('button', { name: 'Save group' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(refresh).toHaveBeenCalled();
    await page.reload();
    expect(groupList().textContent).toContain('Empty (EMPTY): 0 members');
    await user.click(screen.getByRole('button', { name: 'Edit group EMPTY' }));
    const again = within(screen.getByRole('dialog', { name: 'Edit group EMPTY' }));
    expect((again.getByLabelText('Name') as HTMLInputElement).value).toBe('Empty');
    expect(again.getByText('No members.')).toBeTruthy();
  });

  it('WP-530 AC5 removing the last member of a group succeeds and the group stays listed', async () => {
    const globex = FIXTURE_IDS.partner[1] as string;
    data().partnerGroups.push({
      id: 'b2000000-0000-4000-8000-000000000900',
      code: 'SOLO',
      name: 'Solo',
      memberIds: [globex],
    });
    const page = await renderPage();
    expect(groupList().textContent).toContain('Solo (SOLO): 1 members');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit GLOBEX' }));
    await user.click(screen.getByRole('tab', { name: 'Groups' }));
    const form = within(screen.getByRole('form', { name: 'Groups of GLOBEX' }));
    await user.click(form.getByLabelText('Solo (SOLO)'));
    await user.click(form.getByRole('button', { name: 'Save groups' }));
    expect(await form.findByText('Groups saved')).toBeTruthy();
    expect(form.queryByRole('alert')).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await page.reload();
    expect(groupList().textContent).toContain('Solo (SOLO): 0 members');
    expect(groupList().textContent).toContain('Retail buyers (RETAIL): 2 members');
  });

  it('WP-530 AC6 with 250 partners the picker finds and adds the 250th partner', async () => {
    const partners = addPartners();
    expect(partners).toHaveLength(250);
    const last = partners[249] as PartnerRec;
    expect(last.code).toBe('P247');
    const page = await renderPage();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New group' }));
    const dialog = within(screen.getByRole('dialog', { name: 'New group' }));
    await dialog.findByRole('button', { name: 'Add Globex Buyer (GLOBEX)' });
    // Not in the first page: the picker reads 25 partners at a time.
    expect(dialog.queryByRole('button', { name: 'Add Partner 247 (P247)' })).toBeNull();
    await user.type(dialog.getByLabelText('Find partners'), 'P247');
    await user.click(await dialog.findByRole('button', { name: 'Add Partner 247 (P247)' }));
    await user.type(dialog.getByLabelText('Code'), 'FAR');
    await user.type(dialog.getByLabelText('Name'), 'Far end');
    await user.click(dialog.getByRole('button', { name: 'Save group' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await page.reload();
    expect(groupList().textContent).toContain('Far end (FAR): 1 members');
    expect(data().partnerGroups.find((g) => g.code === 'FAR')?.memberIds).toEqual([last.id]);
  });

  it('WP-530 AC6 the picker pages to the 250th partner with More partners', async () => {
    const last = addPartners()[249] as PartnerRec;
    await renderPage();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New group' }));
    const dialog = within(screen.getByRole('dialog', { name: 'New group' }));
    await dialog.findByRole('button', { name: 'Add Globex Buyer (GLOBEX)' });
    for (let i = 0; i < 9; i++) {
      await user.click(dialog.getByRole('button', { name: 'More partners' }));
      await waitFor(() =>
        expect(dialog.getAllByRole('button', { name: /^Add / })).toHaveLength(25 * (i + 2)),
      );
    }
    expect(dialog.getByRole('button', { name: `Add Partner 247 (${last.code})` })).toBeTruthy();
    expect(dialog.queryByRole('button', { name: 'More partners' })).toBeNull();
  });

  it('WP-530 AC6 a group whose only member is the 250th partner is listed', async () => {
    const last = addPartners()[249] as PartnerRec;
    data().partnerGroups.push({
      id: 'b2000000-0000-4000-8000-000000000901',
      code: 'TAIL',
      name: 'Tail',
      memberIds: [last.id],
    });
    await renderPage();
    expect(groupList().textContent).toContain('Tail (TAIL): 1 members');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit group TAIL' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Edit group TAIL' }));
    expect((dialog.getByLabelText('Partner 247 (P247)') as HTMLInputElement).checked).toBe(true);
  });

  it('WP-530 AC7 Q-075 every operation the Partners screen sent fits the default limits', async () => {
    addPartners();
    await renderPage();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New group' }));
    await within(screen.getByRole('dialog')).findAllByRole('button', { name: /^Add / });
    // `execute` throws on a limits error, so reaching here means each operation fitted.
    expect(new Set(api.ops)).toEqual(
      new Set(['ConfigPartners', 'ConfigPartnerGroups', 'ConfigMemberPicker']),
    );
  });
});
