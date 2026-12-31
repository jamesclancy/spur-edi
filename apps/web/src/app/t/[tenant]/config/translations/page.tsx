import { TranslationsScreen } from '../../../../../components/config/translations-screen';
import { scopedRefusal } from '../../../../../components/screen-placeholder';
import type { Editype } from '../../../../../gql/graphql';
import { showArchived } from '../../../../../lib/archive';
import { EDITYPES } from '../../../../../lib/routing-forms';
import { ConfigTranslationRulesQuery } from '../../../../../lib/rule-documents';
import { serverQuery } from '../../../../../server/graphql';
import { loadRoutingChoices } from '../../../../../server/routing-options';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Translations' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

// SPEC-Q-147: every member sees the screen; below Developer it is read-only (AC10, section 15).
/** Translation rules (section 14): editype, message type and active filter on the server. */
export default async function TranslationsPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const query = await searchParams;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const refused = await scopedRefusal(tenant, ['config', 'translations']);
  if (refused) return refused;
  const editype = one(query.editype);
  const active = one(query.active);
  const [data, choices] = await Promise.all([
    serverQuery(
      ConfigTranslationRulesQuery,
      {
        filter: {
          fromEditype: EDITYPES.includes(editype as Editype) ? (editype as Editype) : undefined,
          fromMessageType: one(query.messageType),
          active: active === 'true' ? true : active === 'false' ? false : undefined,
        },
        includeArchived: showArchived(query),
      },
      { tenant },
    ),
    loadRoutingChoices(tenant),
  ]);
  return <TranslationsScreen rules={data.translationRules} choices={choices} />;
}
