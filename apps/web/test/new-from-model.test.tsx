// @vitest-environment happy-dom
// WP-828: the "new partner from a model partner" screen against the WP-008 mock API in process,
// from the seeded demo partner GLOBEX (REQ-WEB-012, REQ-PRT-010, REQ-CH-004, REQ-WEB-004).
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import {
  createLimitsRule,
  createMockWorld,
  createStubContext,
  FIXTURE_IDS,
  schema,
  type World,
} from '@spur/graphql';
import type { Role } from '@spur/ui';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import axe from 'axe-core';
import { graphql, parse, specifiedRules, validate } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFormRegistry } from '../scripts/form-registry';
import { NewPartnerFromModel } from '../src/components/config/new-from-model-flow';
import { PartnersScreen } from '../src/components/config/partners-screen';
import { TenantProviders } from '../src/components/providers';
import { progressKey } from '../src/lib/config/new-from-model-runner';
import { buildFormSchemas } from '../src/lib/form-schemas';
import { loadDiscovery, loadModelCandidates } from '../src/server/new-from-model';

const api = vi.hoisted(() => ({
  world: undefined as World | undefined,
  ops: [] as { op: string; variables: Record<string, unknown> }[],
  fail: undefined as ((op: string) => boolean) | undefined,
}));

async function execute(doc: { toString(): string }, variables: unknown): Promise<unknown> {
  const source = doc.toString();
  const errors = validate(schema, parse(source), [...specifiedRules, createLimitsRule()]);
  if (errors.length > 0) throw new Error(errors.map((e) => e.message).join('; '));
  const op = /\b(?:query|mutation)\s+(\w+)/.exec(source)?.[1] ?? '?';
  api.ops.push({ op, variables: (variables ?? {}) as Record<string, unknown> });
  if (api.fail?.(op)) {
    return {
      upsertChannel: {
        channel: null,
        errors: [
          {
            field: ['input', 'settings', 'host'],
            code: 'FIELD_INVALID',
            message: 'Unreachable host',
          },
        ],
      },
    };
  }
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
const nav = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => nav,
  usePathname: () => '/t/acme/config/partners/new-from',
  useSearchParams: () => new URLSearchParams(),
}));

const forms = buildFormSchemas(createFormRegistry(), {
  envelopeProfileSettings: envelopeProfileSettingsSchema,
  partnerAttributes: partnerAttributesSchema,
});
const schemas = { partner: forms.partner, channels: forms.channels };
const acme = FIXTURE_IDS.tenant[0] as string;
const GLOBEX = FIXTURE_IDS.partner[1] as string;
const USER = 'u-dev';
const DEVELOPER: Role = 'DEVELOPER';
const data = () => api.world?.data[acme] ?? (undefined as never);

/** The page as the server renders it for `role`, with the model chosen. */
async function page(role: Role, model: string | null = GLOBEX, scoped = false) {
  const discovery = model ? await loadDiscovery('acme', model) : null;
  const candidates = await loadModelCandidates('acme', undefined);
  return (
    <TenantProviders tenant="acme" role={role} scoped={scoped}>
      <main>
        <NewPartnerFromModel
          userId={USER}
          discovery={discovery}
          candidates={candidates}
          requested={model ?? undefined}
          schemas={schemas}
        />
      </main>
    </TenantProviders>
  );
}

const fieldset = (name: string) => within(screen.getByRole('group', { name }));

/** Fills the review page for GLOBEX: partner, identifier, both channels and the route. */
async function review(user: ReturnType<typeof userEvent.setup>) {
  const partner = fieldset('Partner');
  await user.type(partner.getByLabelText('Code'), 'NEWCO');
  await user.type(partner.getByLabelText('Name'), 'New Co');
  await user.type(partner.getByLabelText('Identifier value (edifact ZZZ)'), 'NEWCO');
  const sftp = fieldset('Channel like SFTP-IN');
  await user.type(sftp.getByLabelText('Code'), 'NEWCO-SFTP');
  await user.type(sftp.getByLabelText('Name'), 'NewCo SFTP');
  await user.type(sftp.getByLabelText('host'), 'sftp.newco.test');
  const as2 = fieldset('Channel like AS2-OUT');
  await user.type(as2.getByLabelText('Code'), 'NEWCO-AS2');
  await user.type(as2.getByLabelText('Name'), 'NewCo AS2');
  await user.type(as2.getByLabelText('url'), 'https://as2.newco.test');
  const route = fieldset('Route like GLOBEX-ORDERS');
  await user.type(route.getByLabelText('Code'), 'NEWCO-ORDERS');
  await user.type(route.getByLabelText('Name'), 'NewCo orders');
}

const step = (key: string) =>
  screen
    .getByRole('list', { name: 'Steps' })
    .querySelector(`li[data-step="${key}"]`) as HTMLElement;
const ops = (name: string) => api.ops.filter((o) => o.op === name);
const start = () => screen.getByRole('button', { name: 'Create the partner and its items' });

beforeEach(() => {
  api.world = createMockWorld();
  api.ops.length = 0;
  api.fail = undefined;
  localStorage.clear();
  nav.push.mockClear();
  nav.replace.mockClear();
});
afterEach(cleanup);

describe('WP-828 new partner from a model partner', () => {
  it('WP-828 AC1 REQ-PRT-010 from GLOBEX the copy resolves to the copied rule for the new partner', async () => {
    const user = userEvent.setup();
    render(await page('ADMIN'));
    await review(user);
    await user.click(start());
    await screen.findByRole('heading', { name: 'Which rule fires' });
    const partner = data().partners.find((p) => p.code === 'NEWCO');
    expect(partner?.identifiers.map((i) => i.value)).toEqual(['NEWCO']);
    const rule = data().rules.find((r) => r.fromPartnerId === partner?.id);
    expect(rule).toBeDefined();
    const check = await screen.findByText(/the copied rule fires/i);
    expect(check.closest('li')?.getAttribute('data-check')).toBe('copied');
    const resolved = ops('ResolveTranslation')[0]?.variables;
    expect(resolved?.input).toMatchObject({
      fromEditype: 'EDIFACT',
      fromMessageType: 'ORDERS',
      fromPartnerId: partner?.id,
    });
    const route = data().routes.find((r) => r.code === 'NEWCO-ORDERS');
    expect(route?.outbound[0]?.toPartnerId).toBe(partner?.id);
    expect(data().channels.filter((c) => c.code.startsWith('NEWCO-'))).toHaveLength(2);
    expect(data().envelopeProfiles.filter((e) => e.partnerId === partner?.id)).toHaveLength(1);
  });

  it('WP-828 AC2 a failure at the channel step keeps partner and profile, and Retry continues there', async () => {
    const user = userEvent.setup();
    api.fail = (op) => op === 'UpsertChannel';
    render(await page('DEVELOPER'));
    await review(user);
    await user.click(start());
    await waitFor(() =>
      expect(step(`channel:${FIXTURE_IDS.channel[0]}`).dataset.state).toBe('failed'),
    );
    expect(
      within(step(`channel:${FIXTURE_IDS.channel[0]}`)).getByRole('alert').textContent,
    ).toContain('Unreachable host');
    expect(step('partner').dataset.state).toBe('done');
    expect(step(`profile:${FIXTURE_IDS.envelopeProfile[0]}`).dataset.state).toBe('done');
    expect(data().partners.filter((p) => p.code === 'NEWCO')).toHaveLength(1);

    api.fail = undefined;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('heading', { name: 'Which rule fires' });
    expect(data().partners.filter((p) => p.code === 'NEWCO')).toHaveLength(1);
    expect(ops('UpsertPartner')).toHaveLength(2);
    expect(ops('UpsertEnvelopeProfile')).toHaveLength(1);
    expect(
      data().envelopeProfiles.filter((e) => e.settings && e.partnerId !== GLOBEX),
    ).toHaveLength(1);
  });

  it('WP-828 AC3 a reload resumes at the failed step; archive archives every created item and clears progress', async () => {
    const user = userEvent.setup();
    api.fail = (op) => op === 'UpsertChannel';
    const view = render(await page('ADMIN'));
    await review(user);
    await user.click(start());
    await waitFor(() =>
      expect(step(`channel:${FIXTURE_IDS.channel[0]}`).dataset.state).toBe('failed'),
    );
    view.unmount();

    render(await page('ADMIN'));
    await waitFor(() =>
      expect(step(`channel:${FIXTURE_IDS.channel[0]}`).dataset.state).toBe('failed'),
    );
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Archive what this flow created' }));
    await screen.findByText('Every item this flow created is archived.');
    const partner = data().partners.find((p) => p.code === 'NEWCO');
    expect(partner?.archivedAt).toBeTruthy();
    const profile = data().envelopeProfiles.find((e) => e.partnerId === partner?.id);
    expect(profile?.archivedAt).toBeTruthy();
    expect(ops('ArchiveConfigItem').map((o) => o.variables.kind)).toEqual([
      'ENVELOPE_PROFILE',
      'PARTNER',
    ]);
    expect(localStorage.getItem(progressKey(USER, 'acme'))).toBeNull();
  });

  it('WP-828 AC4 local storage never holds a secret or a write-only field', async () => {
    const user = userEvent.setup();
    const sftp = data().channels.find((c) => c.code === 'SFTP-IN');
    if (!sftp) throw new Error('no SFTP-IN');
    sftp.settings = { ...(sftp.settings as object), password: 'hunter2-secret', username: 'acme' };
    api.fail = (op) => op === 'UpsertRoute';
    render(await page('ADMIN'));
    await review(user);
    await user.click(start());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy());
    const stored = localStorage.getItem(progressKey(USER, 'acme')) ?? '';
    expect(stored).toContain('NEWCO');
    expect(stored).not.toContain('hunter2-secret');
    expect(stored).not.toContain('password');
  });

  it('WP-828 AC5 REQ-CH-004 a Developer ends with the secret hand-off list and never sets a secret', async () => {
    const user = userEvent.setup();
    render(await page('DEVELOPER'));
    await review(user);
    await user.click(start());
    const handOff = within(
      await screen.findByRole('region', { name: 'Channel secrets for an Admin' }),
    );
    const sftp = data().channels.find((c) => c.code === 'NEWCO-SFTP');
    const link = handOff.getByRole('link', { name: 'NEWCO-SFTP' });
    expect(link.getAttribute('href')).toBe(`/t/acme/config/channels/${sftp?.id}`);
    // The AS2 channel type has no secret fields, so it is not listed.
    expect(handOff.queryByRole('link', { name: 'NEWCO-AS2' })).toBeNull();
    expect(api.ops.some((o) => o.op === 'SetChannelSecret')).toBe(false);
  });

  it('WP-828 AC6 REQ-WEB-007 axe finds no serious issue on the review page and the result', async () => {
    const user = userEvent.setup();
    render(await page('ADMIN'));
    const run = () =>
      axe.run(screen.getByRole('main'), {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
        rules: { 'color-contrast': { enabled: false } },
      });
    const serious = (r: Awaited<ReturnType<typeof run>>) =>
      r.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => v.id);
    expect(serious(await run())).toEqual([]);
    await review(user);
    await user.click(start());
    await screen.findByRole('heading', { name: 'Which rule fires' });
    expect(serious(await run())).toEqual([]);
  });

  it('WP-828 AC6 REQ-WEB-004 the flow and its entry are hidden for Viewers and Operators', async () => {
    for (const role of ['VIEWER', 'OPERATOR'] as const) {
      const view = render(await page(role));
      expect(screen.queryByRole('button', { name: 'Create the partner and its items' })).toBeNull();
      expect(screen.getByText(/needs the Developer or Admin role/)).toBeTruthy();
      view.unmount();
      const list = render(
        <TenantProviders tenant="acme" role={role}>
          <PartnersScreen
            partners={[]}
            pageInfo={{ hasNextPage: false }}
            groups={[]}
            partnerSchema={forms.partner}
            envelopeSchemas={forms.envelope}
          />
        </TenantProviders>,
      );
      expect(screen.queryByRole('link', { name: 'New partner from a model' })).toBeNull();
      list.unmount();
    }
    render(
      <TenantProviders tenant="acme" role={DEVELOPER}>
        <PartnersScreen
          partners={[]}
          pageInfo={{ hasNextPage: false }}
          groups={[]}
          partnerSchema={forms.partner}
          envelopeSchemas={forms.envelope}
        />
      </TenantProviders>,
    );
    expect(
      screen.getByRole('link', { name: 'New partner from a model' }).getAttribute('href'),
    ).toBe('/t/acme/config/partners/new-from');
  });

  it('WP-828 without a model the page lists partners to choose from, and resumes a stored flow', async () => {
    render(await page('ADMIN', null));
    const choose = screen.getByRole('link', { name: 'Use GLOBEX as the model' });
    expect(choose.getAttribute('href')).toBe(`/t/acme/config/partners/new-from?model=${GLOBEX}`);
    cleanup();
    localStorage.setItem(
      progressKey(USER, 'acme'),
      JSON.stringify({
        version: 1,
        modelId: GLOBEX,
        inputs: {
          partner: { code: 'X', name: 'X', identifiers: [] },
          profiles: {},
          channels: {},
          routes: {},
        },
        created: {},
      }),
    );
    await act(async () => {
      render(await page('ADMIN', null));
    });
    await waitFor(() =>
      expect(nav.replace).toHaveBeenCalledWith(`/t/acme/config/partners/new-from?model=${GLOBEX}`),
    );
  });

  it('WP-828 AC6 REQ-SEC-015 the flow and its entry are hidden for partner-scoped members', async () => {
    const view = render(await page('ADMIN', GLOBEX, true));
    expect(screen.queryByRole('button', { name: 'Create the partner and its items' })).toBeNull();
    expect(screen.getByText(/without a partner scope/)).toBeTruthy();
    view.unmount();
    render(
      <TenantProviders tenant="acme" role={DEVELOPER} scoped>
        <PartnersScreen
          partners={[]}
          pageInfo={{ hasNextPage: false }}
          groups={[]}
          partnerSchema={forms.partner}
          envelopeSchemas={forms.envelope}
        />
      </TenantProviders>,
    );
    expect(screen.queryByRole('link', { name: 'New partner from a model' })).toBeNull();
  });

  it('WP-828 AC4 stored progress naming the model partner is refused and can be discarded', async () => {
    const user = userEvent.setup();
    const route = FIXTURE_IDS.route[0] as string;
    localStorage.setItem(
      progressKey(USER, 'acme'),
      JSON.stringify({
        version: 1,
        modelId: GLOBEX,
        inputs: {
          partner: { code: 'NEWCO', name: 'New Co', identifiers: [] },
          profiles: {},
          channels: {},
          routes: {},
        },
        created: { partner: GLOBEX, [`route:${route}`]: route },
      }),
    );
    render(await page('ADMIN'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/cannot be used/);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Archive what this flow created' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Discard the saved progress' }));
    expect(localStorage.getItem(progressKey(USER, 'acme'))).toBeNull();
    await screen.findByRole('heading', { name: 'Review the new partner' });
    expect(api.ops.filter((o) => !/^Config|^Routing|^ResolveTranslation/.test(o.op))).toEqual([]);
    expect(data().partners.find((p) => p.id === GLOBEX)?.code).toBe('GLOBEX');
  });

  it('WP-828 a double click on Retry starts one run', async () => {
    const user = userEvent.setup();
    api.fail = (op) => op === 'UpsertChannel';
    render(await page('ADMIN'));
    await review(user);
    await user.click(start());
    const retry = await screen.findByRole('button', { name: 'Retry' });
    api.fail = undefined;
    await act(async () => {
      retry.click();
      retry.click();
    });
    await screen.findByRole('heading', { name: 'Which rule fires' });
    expect(ops('UpsertChannel')).toHaveLength(3);
    expect(data().channels.filter((c) => c.code.startsWith('NEWCO-'))).toHaveLength(2);
  });

  it('WP-828 AC4 stored ids of a third partner and its items are refused; nothing is written', async () => {
    const user = userEvent.setup();
    const world = data();
    const thirdId = 'b1000000-0000-4000-8000-000000009001';
    world.partners.push({
      id: thirdId,
      code: 'THIRD',
      name: 'Third',
      isSelf: false,
      active: true,
      ackSlaMinutes: null,
      attributes: {},
      identifiers: [
        {
          id: 'b4000000-0000-4000-8000-000000009001',
          standard: 'edifact',
          qualifier: 'ZZZ',
          value: 'THIRD',
        },
      ],
    });
    const sftp = FIXTURE_IDS.channel[0] as string;
    const route = FIXTURE_IDS.route[0] as string;
    const rule = FIXTURE_IDS.rule[1] as string;
    const profile = FIXTURE_IDS.envelopeProfile[0] as string;
    // The third partner's own profile and route; none of these ids is one of the model's.
    const thirdProfile = 'b3000000-0000-4000-8000-000000009001';
    const thirdRoute = 'd1000000-0000-4000-8000-000000009001';
    world.envelopeProfiles.push({
      id: thirdProfile,
      partnerId: thirdId,
      editype: 'edifact',
      settings: { editype: 'edifact' },
    });
    const globexRoute = world.routes[0];
    if (!globexRoute) throw new Error('no route');
    world.routes.push({
      ...globexRoute,
      id: thirdRoute,
      code: 'THIRD-ORDERS',
      outbound: globexRoute.outbound.map((l) => ({ ...l, toPartnerId: thirdId })),
    });
    localStorage.setItem(
      progressKey(USER, 'acme'),
      JSON.stringify({
        version: 1,
        modelId: GLOBEX,
        inputs: {
          partner: { code: 'NEWCO', name: 'New Co', identifiers: [] },
          profiles: {},
          channels: { [sftp]: { copy: true, code: 'NEWCO-SFTP', name: 'x', settings: {} } },
          routes: { [route]: { code: 'NEWCO-ORDERS', name: 'x' } },
        },
        created: {
          partner: thirdId,
          identifiers: thirdId,
          [`profile:${profile}`]: thirdProfile,
          [`channel:${sftp}`]: FIXTURE_IDS.channel[1],
          [`route:${route}`]: thirdRoute,
          [`rule:${rule}`]: FIXTURE_IDS.rule[0],
        },
      }),
    );
    render(await page('ADMIN'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/cannot be used/);
    expect(screen.queryByRole('button', { name: 'Archive what this flow created' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Discard the saved progress' }));
    expect(api.ops.filter((o) => !/^Config|^Routing|^Resolve/.test(o.op))).toEqual([]);
    expect(world.partners.find((p) => p.id === thirdId)?.code).toBe('THIRD');
    expect(world.partners.find((p) => p.id === thirdId)?.archivedAt ?? null).toBeNull();
    expect(world.routes.find((r) => r.id === thirdRoute)?.archivedAt ?? null).toBeNull();
  });

  it('WP-828 AC3 with a model rule to its own group, a reload accepts the flow and archives it', async () => {
    const user = userEvent.setup();
    const retail = FIXTURE_IDS.partnerGroup[0] as string;
    const base = data().rules[1];
    if (!base) throw new Error('no GLOBEX rule');
    data().rules.push({ ...base, id: 'f4000000-0000-4000-8000-000000009001', toGroupId: retail });
    const view = render(await page('ADMIN'));
    await review(user);
    await user.click(start());
    await screen.findByRole('heading', { name: 'Which rule fires' });
    view.unmount();

    render(await page('ADMIN'));
    await screen.findByRole('heading', { name: 'Which rule fires' });
    expect(screen.queryByText(/cannot be used/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Archive what this flow created' }));
    await screen.findByText('Every item this flow created is archived.');
    const partner = data().partners.find((p) => p.code === 'NEWCO');
    expect(partner?.archivedAt).toBeTruthy();
    const copies = data().rules.filter((r) => r.fromPartnerId === partner?.id);
    expect(copies).toHaveLength(2);
    expect(copies.every((r) => r.archivedAt)).toBe(true);
  });
});
