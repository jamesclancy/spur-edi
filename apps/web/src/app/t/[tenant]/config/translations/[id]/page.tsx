import { ItemNotFound } from '../../../../../../components/config/item-not-found';
import { RuleItem } from '../../../../../../components/config/translations-screen';
import { scopedRefusal } from '../../../../../../components/screen-placeholder';
import { ConfigTranslationRulesQuery } from '../../../../../../lib/rule-documents';
import { serverQuery } from '../../../../../../server/graphql';
import { loadRoutingChoices } from '../../../../../../server/routing-options';
import { membershipFor } from '../../../membership';

export const metadata = { title: 'Translation rule' };

type Props = { params: Promise<{ tenant: string; id: string }> };

// SPEC-Q-147: every member sees the rule; below Developer it is read-only (Q-151).
/** One translation rule (Q-140). The schema has no rule by id, so it is found in the list. */
export default async function TranslationRulePage({ params }: Props) {
  const { tenant, id } = await params;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const refused = await scopedRefusal(tenant, ['config', 'translations']);
  if (refused) return refused;
  const [data, choices] = await Promise.all([
    // CR-087: an archived rule keeps its page, with Restore.
    serverQuery(ConfigTranslationRulesQuery, { filter: null, includeArchived: true }, { tenant }),
    loadRoutingChoices(tenant),
  ]);
  const rule = data.translationRules.find((r) => r.id === id);
  if (!rule) {
    return (
      <ItemNotFound
        what="Translation rule"
        listHref={`/t/${encodeURIComponent(tenant)}/config/translations`}
      />
    );
  }
  return <RuleItem rule={rule} choices={choices} />;
}
